"""Load, clean and summarise the service-usage dataset.

Everything the dashboard shows is computed here, so it can be tested without
the web server. Cleaning never silently changes data: every row that is
dropped, merged or altered produces an entry in the `issues` list, which the
page shows under "Data notes".
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from dataclasses import dataclass, asdict
from datetime import date, timedelta

# --- Thresholds for "needs attention" (recent window vs the window before) ---
ERROR_RATE_RATIO_ALERT = 1.5  # error rate up 50%+ ...
ERROR_RATE_FLOOR = 0.005  # ... and at least 0.5% now (ignore noise on tiny rates)
P95_RATIO_ALERT = 1.25  # p95 latency up 25%+
COST_RATIO_WATCH = 1.25  # spend up 25%+
TREND_WINDOW_DAYS = 7  # a full week, so weekday/weekend mix is the same on both sides


@dataclass
class Record:
    date: str
    service: str
    region: str
    requests: int
    errors: int
    p95_ms: float | None
    cost_usd: float | None


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _parse_date(v) -> str | None:
    try:
        return date.fromisoformat(v).isoformat()
    except (TypeError, ValueError):
        return None


def load(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def clean(raw: list[dict]) -> tuple[list[Record], list[dict]]:
    """Return (clean records, issues). Rules, in order:

    1. Rows with an unusable date/service/requests/errors are dropped.
    2. A missing p95 is kept as None (excluded from latency averages only).
    3. A negative or non-numeric cost is set to None (excluded from cost sums),
       rather than guessed (e.g. abs()) -- the original is shown in the issue.
    4. Service names are trimmed and lower-cased.
    5. Exact duplicate (date, service) rows are collapsed to one.
    6. A row that only matches a service after case-folding AND collides with a
       different row for that service/day is quarantined, not merged: summing
       it would silently corrupt the real service's numbers.
    7. Days missing for a service are reported (not filled in).
    """
    issues: list[dict] = []
    staged: list[tuple[Record, str, dict]] = []  # (record, raw service name, raw row)

    for row in raw:
        if not isinstance(row, dict):
            issues.append({"kind": "dropped_row", "detail": "Row is not an object", "row": row})
            continue
        d = _parse_date(row.get("date"))
        svc_raw = row.get("service")
        req, err = row.get("requests"), row.get("errors")
        problems = []
        if d is None:
            problems.append("bad date")
        if not isinstance(svc_raw, str) or not svc_raw.strip():
            problems.append("missing service")
        if not _is_number(req) or req < 0:
            problems.append("bad requests")
        if not _is_number(err) or err < 0:
            problems.append("bad errors")
        elif _is_number(req) and err > req:
            problems.append("errors > requests")
        if problems:
            issues.append({"kind": "dropped_row", "detail": "Dropped: " + ", ".join(problems), "row": row})
            continue

        p95 = row.get("p95_ms")
        if not _is_number(p95) or p95 < 0:
            issues.append({
                "kind": "missing_p95",
                "detail": f"{svc_raw} {d}: p95 latency is {'missing' if p95 is None else repr(p95)}; excluded from latency figures",
                "row": row,
            })
            p95 = None

        cost = row.get("cost_usd")
        if not _is_number(cost) or cost < 0:
            issues.append({
                "kind": "invalid_cost",
                "detail": f"{svc_raw} {d}: cost is {'missing' if cost is None else repr(cost)}; excluded from cost totals (not guessed)",
                "row": row,
            })
            cost = None

        svc = svc_raw.strip().lower()
        rec = Record(d, svc, str(row.get("region") or "").strip(), int(req), int(err), p95, cost)
        staged.append((rec, svc_raw, row))

    # Group by (date, service) to find duplicates and collisions.
    groups: dict[tuple[str, str], list[tuple[Record, str, dict]]] = defaultdict(list)
    for item in staged:
        groups[(item[0].date, item[0].service)].append(item)

    canonical_names = {svc_raw for _, svc_raw, _ in staged if svc_raw == svc_raw.strip().lower()}
    records: list[Record] = []
    quarantined: list[tuple[Record, str, dict]] = []

    for (d, svc), items in groups.items():
        kept: list[tuple[Record, str, dict]] = []
        for item in items:
            rec, svc_raw, row = item
            if any(asdict(rec) == asdict(k[0]) for k in kept):
                issues.append({"kind": "duplicate", "detail": f"{svc} {d}: exact duplicate row removed", "row": row})
                continue
            if kept:
                # Conflicting second row for the same service/day: prefer the
                # one whose name was already canonical.
                if svc_raw in canonical_names and kept[0][1] not in canonical_names:
                    quarantined.append(kept[0])
                    kept = [item]
                else:
                    quarantined.append(item)
                continue
            kept.append(item)
        records.extend(k[0] for k in kept)

    for item in _renamed_rows(staged, quarantined):
        rec, svc_raw, row = item
        issues.append({"kind": "service_name", "detail": f"'{svc_raw}' normalised to '{rec.service}'", "row": row})

    all_dates = sorted({r.date for r in records})
    services = sorted({r.service for r in records})
    have = {(r.date, r.service) for r in records}
    missing = defaultdict(list)
    if all_dates:
        span = _date_span(all_dates[0], all_dates[-1])
        for s in services:
            for d in span:
                if (d, s) not in have:
                    missing[d].append(s)
                    issues.append({"kind": "missing_day", "detail": f"{s} has no data for {d}", "row": None})

    for rec, svc_raw, row in quarantined:
        hint = _guess_owner(rec, records, missing.get(rec.date, []))
        detail = (f"'{svc_raw}' {rec.date} conflicts with the existing {rec.service} row for that day "
                  f"({rec.requests:,} vs typical {_median_requests(records, rec.service):,.0f} requests). "
                  "Quarantined, not counted.")
        if hint:
            detail += f" It looks like {hint}'s missing {rec.date} row; not reassigned automatically."
        issues.append({"kind": "quarantined_row", "detail": detail, "row": row})

    records.sort(key=lambda r: (r.date, r.service))
    return records, issues


def _renamed_rows(staged, quarantined):
    q = {id(x) for x in quarantined}
    return [x for x in staged if x[1] != x[0].service and id(x) not in q]


def _date_span(start: str, end: str) -> list[str]:
    a, b = date.fromisoformat(start), date.fromisoformat(end)
    return [(a + timedelta(days=i)).isoformat() for i in range((b - a).days + 1)]


def _median(vals):
    vals = sorted(vals)
    if not vals:
        return None
    m = len(vals) // 2
    return vals[m] if len(vals) % 2 else (vals[m - 1] + vals[m]) / 2


def _median_requests(records, service):
    return _median([r.requests for r in records if r.service == service]) or 0


def _guess_owner(rec: Record, records: list[Record], candidates: list[str]) -> str | None:
    """Among services missing this day, the one whose typical volume is closest."""
    best, best_dist = None, math.log(2)  # must be within 2x to count as a match
    for s in candidates:
        med = _median_requests(records, s)
        if med and rec.requests:
            dist = abs(math.log(rec.requests / med))
            if dist < best_dist:
                best, best_dist = s, dist
    return best


# ---------------------------------------------------------------- summaries


def _agg(rows: list[Record]) -> dict:
    req = sum(r.requests for r in rows)
    err = sum(r.errors for r in rows)
    p95s = [r.p95_ms for r in rows if r.p95_ms is not None]
    costs = [r.cost_usd for r in rows if r.cost_usd is not None]
    return {
        "requests": req,
        "errors": err,
        "error_rate": err / req if req else None,
        # Percentiles can't be averaged exactly; a request-weighted mean of the
        # daily p95s is a reasonable "typical p95" for a trend signal.
        "p95_ms": (sum(r.p95_ms * r.requests for r in rows if r.p95_ms is not None)
                   / sum(r.requests for r in rows if r.p95_ms is not None)) if p95s else None,
        "cost_usd": round(sum(costs), 2),
        # Per-row average, so a missing day doesn't look like a drop in spend.
        "cost_per_row": (sum(costs) / len(costs)) if costs else None,
        "cost_days_missing": len(rows) - len(costs),
        "days": len({r.date for r in rows}),
    }


def _ratio(new, old):
    if new is None or old in (None, 0):
        return None
    return new / old


def summarize(records: list[Record], services: list[str] | None = None,
              start: str | None = None, end: str | None = None) -> dict:
    rows = [r for r in records
            if (not services or r.service in services)
            and (not start or r.date >= start)
            and (not end or r.date <= end)]
    days = sorted({r.date for r in rows})

    # Trend windows: last N days vs the N days before, N = 7 or half the range.
    w = min(TREND_WINDOW_DAYS, len(days) // 2)
    recent_days = set(days[-w:]) if w else set()
    prior_days = set(days[-2 * w:-w]) if w else set()

    by_service: dict[str, list[Record]] = defaultdict(list)
    for r in rows:
        by_service[r.service].append(r)

    service_rows = []
    alerts = []
    for svc, srows in sorted(by_service.items()):
        total = _agg(srows)
        recent = _agg([r for r in srows if r.date in recent_days])
        prior = _agg([r for r in srows if r.date in prior_days])
        trend = {
            "error_rate_ratio": _ratio(recent["error_rate"], prior["error_rate"]),
            "p95_ratio": _ratio(recent["p95_ms"], prior["p95_ms"]),
            "cost_ratio": _ratio(recent["cost_per_row"], prior["cost_per_row"]),
        }
        reasons, status = [], "ok"
        if (trend["error_rate_ratio"] and trend["error_rate_ratio"] >= ERROR_RATE_RATIO_ALERT
                and recent["error_rate"] >= ERROR_RATE_FLOOR):
            reasons.append(f"error rate {prior['error_rate']:.2%} → {recent['error_rate']:.2%}")
            status = "alert"
        if trend["p95_ratio"] and trend["p95_ratio"] >= P95_RATIO_ALERT:
            reasons.append(f"p95 {prior['p95_ms']:.0f} → {recent['p95_ms']:.0f} ms")
            status = "alert"
        if trend["cost_ratio"] and trend["cost_ratio"] >= COST_RATIO_WATCH:
            reasons.append(f"daily spend ${prior['cost_per_row']:.0f} → ${recent['cost_per_row']:.0f}")
            status = "alert" if status == "alert" else "watch"
        if reasons:
            onset = _onset(srows) if status == "alert" else None
            alerts.append({"service": svc, "status": status, "reasons": reasons, "since": onset})

        series = [{"date": r.date, "requests": r.requests, "errors": r.errors,
                   "error_rate": r.errors / r.requests if r.requests else None,
                   "p95_ms": r.p95_ms, "cost_usd": r.cost_usd}
                  for r in sorted(srows, key=lambda r: r.date)]
        service_rows.append({
            "service": svc,
            "region": _mode([r.region for r in srows]),
            **total,
            "cost_per_million": (total["cost_usd"] / total["requests"] * 1e6) if total["requests"] else None,
            "recent": recent, "prior": prior, "trend": trend,
            "status": status, "reasons": reasons, "series": series,
        })

    overall = _agg(rows)
    recent_all = _agg([r for r in rows if r.date in recent_days])
    prior_all = _agg([r for r in rows if r.date in prior_days])
    daily = []
    for d in days:
        a = _agg([r for r in rows if r.date == d])
        daily.append({"date": d, **{k: a[k] for k in ("requests", "errors", "error_rate", "cost_usd")}})

    # Spend per day = sum of each service's average daily cost, so a missing or
    # invalid row for one service doesn't read as a drop in total spend.
    def spend(window):
        vals = [s[window]["cost_per_row"] for s in service_rows if s[window]["cost_per_row"] is not None]
        return round(sum(vals), 2) if vals else None

    alerts.sort(key=lambda a: (a["status"] != "alert", a["service"]))
    return {
        "range": {"start": days[0] if days else None, "end": days[-1] if days else None, "days": len(days)},
        "window_days": w,
        "overall": overall,
        "recent": recent_all,
        "prior": prior_all,
        "spend_per_day": {"recent": spend("recent"), "prior": spend("prior")},
        "alerts": alerts,
        "services": service_rows,
        "daily": daily,
    }


def _mode(vals):
    counts = defaultdict(int)
    for v in vals:
        counts[v] += 1
    return max(counts, key=counts.get) if counts else None


def _onset(srows: list[Record]) -> str | None:
    """First day of the current run where error rate or p95 left its normal band
    (more than 1.5x the median of the first half of the data)."""
    srows = sorted(srows, key=lambda r: r.date)
    base = srows[: max(len(srows) // 2, 1)]
    er_med = _median([r.errors / r.requests for r in base if r.requests])
    p95_med = _median([r.p95_ms for r in base if r.p95_ms is not None])
    onset = None
    for r in srows:
        er = r.errors / r.requests if r.requests else 0
        bad = (er_med and er > 1.5 * er_med) or (p95_med and r.p95_ms is not None and r.p95_ms > 1.25 * p95_med)
        if bad:
            onset = onset or r.date
        else:
            onset = None
    return onset
