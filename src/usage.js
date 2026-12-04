// Load, clean and summarise the service-usage dataset.
//
// Everything the dashboard shows is computed here, so it can be tested without
// the web server. Cleaning never silently changes data: every row that is
// dropped, merged or altered produces an entry in the `issues` list, which the
// page shows under "Data notes".

import { readFileSync } from "node:fs";

// --- Thresholds for "needs attention" (recent window vs the window before) ---
export const ERROR_RATE_RATIO_ALERT = 1.5; // error rate up 50%+ ...
export const ERROR_RATE_FLOOR = 0.005; // ... and at least 0.5% now (ignore noise on tiny rates)
export const P95_RATIO_ALERT = 1.25; // p95 latency up 25%+
export const COST_RATIO_WATCH = 1.25; // spend up 25%+
export const TREND_WINDOW_DAYS = 7; // a full week, so weekday/weekend mix is the same on both sides

const DAY_MS = 86_400_000;

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const fmtInt = (v) => Math.round(v).toLocaleString("en-US");
const pct = (v) => (v * 100).toFixed(2) + "%";
const show = (v) => (v === null || v === undefined ? "missing" : JSON.stringify(v));

function parseDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}
export const isIsoDate = (v) => parseDate(v) !== null;

export function load(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Return { records, issues }. Rules, in order:
 *  1. Rows with an unusable date/service/requests/errors are dropped.
 *  2. A missing p95 is kept as null (excluded from latency averages only).
 *  3. A negative or non-numeric cost is set to null (excluded from cost sums),
 *     rather than guessed (e.g. Math.abs) -- the original is shown in the issue.
 *  4. Service names are trimmed and lower-cased.
 *  5. Exact duplicate (date, service) rows are collapsed to one.
 *  6. A row that only matches a service after case-folding AND collides with a
 *     different row for that service/day is quarantined, not merged: summing
 *     it would silently corrupt the real service's numbers.
 *  7. Days missing for a service are reported (not filled in).
 */
export function clean(raw) {
  const issues = [];
  const staged = []; // { rec, svcRaw, row }

  for (const row of raw) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      issues.push({ kind: "dropped_row", detail: "Row is not an object", row });
      continue;
    }
    const d = parseDate(row.date);
    const svcRaw = row.service;
    const req = row.requests, err = row.errors;
    const problems = [];
    if (d === null) problems.push("bad date");
    if (typeof svcRaw !== "string" || !svcRaw.trim()) problems.push("missing service");
    if (!isNumber(req) || req < 0) problems.push("bad requests");
    if (!isNumber(err) || err < 0) problems.push("bad errors");
    else if (isNumber(req) && err > req) problems.push("errors > requests");
    if (problems.length) {
      issues.push({ kind: "dropped_row", detail: "Dropped: " + problems.join(", "), row });
      continue;
    }

    let p95 = row.p95_ms;
    if (!isNumber(p95) || p95 < 0) {
      issues.push({ kind: "missing_p95", detail: `${svcRaw} ${d}: p95 latency is ${show(p95)}; excluded from latency figures`, row });
      p95 = null;
    }
    let cost = row.cost_usd;
    if (!isNumber(cost) || cost < 0) {
      issues.push({ kind: "invalid_cost", detail: `${svcRaw} ${d}: cost is ${show(cost)}; excluded from cost totals (not guessed)`, row });
      cost = null;
    }

    const rec = {
      date: d,
      service: svcRaw.trim().toLowerCase(),
      region: String(row.region ?? "").trim(),
      requests: Math.trunc(req),
      errors: Math.trunc(err),
      p95_ms: p95,
      cost_usd: cost,
    };
    staged.push({ rec, svcRaw, row });
  }

  // Group by (date, service) to find duplicates and collisions.
  const groups = new Map();
  for (const item of staged) {
    const key = `${item.rec.date}|${item.rec.service}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const canonical = new Set(staged.filter((x) => x.svcRaw === x.svcRaw.trim().toLowerCase()).map((x) => x.svcRaw));
  const sameRecord = (a, b) => Object.keys(a).every((k) => a[k] === b[k]);
  const records = [];
  const quarantined = [];

  for (const items of groups.values()) {
    let kept = [];
    for (const item of items) {
      if (kept.some((k) => sameRecord(k.rec, item.rec))) {
        issues.push({ kind: "duplicate", detail: `${item.rec.service} ${item.rec.date}: exact duplicate row removed`, row: item.row });
        continue;
      }
      if (kept.length) {
        // Conflicting second row for the same service/day: prefer the one
        // whose name was already canonical.
        if (canonical.has(item.svcRaw) && !canonical.has(kept[0].svcRaw)) {
          quarantined.push(kept[0]);
          kept = [item];
        } else {
          quarantined.push(item);
        }
        continue;
      }
      kept.push(item);
    }
    records.push(...kept.map((k) => k.rec));
  }

  for (const item of staged) {
    if (item.svcRaw !== item.rec.service && !quarantined.includes(item)) {
      issues.push({ kind: "service_name", detail: `'${item.svcRaw}' normalised to '${item.rec.service}'`, row: item.row });
    }
  }

  const allDates = [...new Set(records.map((r) => r.date))].sort();
  const services = [...new Set(records.map((r) => r.service))].sort();
  const have = new Set(records.map((r) => `${r.date}|${r.service}`));
  const missing = new Map();
  if (allDates.length) {
    const span = dateSpan(allDates[0], allDates.at(-1));
    for (const s of services) {
      for (const d of span) {
        if (!have.has(`${d}|${s}`)) {
          if (!missing.has(d)) missing.set(d, []);
          missing.get(d).push(s);
          issues.push({ kind: "missing_day", detail: `${s} has no data for ${d}`, row: null });
        }
      }
    }
  }

  for (const { rec, svcRaw, row } of quarantined) {
    const hint = guessOwner(rec, records, missing.get(rec.date) || []);
    let detail = `'${svcRaw}' ${rec.date} conflicts with the existing ${rec.service} row for that day ` +
      `(${fmtInt(rec.requests)} vs typical ${fmtInt(medianRequests(records, rec.service))} requests). Quarantined, not counted.`;
    if (hint) detail += ` It looks like ${hint}'s missing ${rec.date} row; not reassigned automatically.`;
    issues.push({ kind: "quarantined_row", detail, row });
  }

  records.sort((a, b) => (a.date + a.service < b.date + b.service ? -1 : a.date + a.service > b.date + b.service ? 1 : 0));
  return { records, issues };
}

function dateSpan(start, end) {
  const out = [];
  for (let t = Date.parse(start + "T00:00:00Z"); t <= Date.parse(end + "T00:00:00Z"); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function median(vals) {
  const v = [...vals].sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const medianRequests = (records, service) => median(records.filter((r) => r.service === service).map((r) => r.requests)) || 0;

/** Among services missing this day, the one whose typical volume is closest (within 2x). */
function guessOwner(rec, records, candidates) {
  let best = null, bestDist = Math.log(2);
  for (const s of candidates) {
    const med = medianRequests(records, s);
    if (med && rec.requests) {
      const dist = Math.abs(Math.log(rec.requests / med));
      if (dist < bestDist) { best = s; bestDist = dist; }
    }
  }
  return best;
}

// ---------------------------------------------------------------- summaries

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

function agg(rows) {
  const requests = sum(rows.map((r) => r.requests));
  const errors = sum(rows.map((r) => r.errors));
  const withP95 = rows.filter((r) => r.p95_ms !== null);
  const costs = rows.map((r) => r.cost_usd).filter((c) => c !== null);
  const p95Weight = sum(withP95.map((r) => r.requests));
  return {
    requests,
    errors,
    error_rate: requests ? errors / requests : null,
    // Percentiles can't be averaged exactly; a request-weighted mean of the
    // daily p95s is a reasonable "typical p95" for a trend signal.
    p95_ms: withP95.length && p95Weight ? sum(withP95.map((r) => r.p95_ms * r.requests)) / p95Weight : null,
    cost_usd: Math.round(sum(costs) * 100) / 100,
    // Per-row average, so a missing day doesn't look like a drop in spend.
    cost_per_row: costs.length ? sum(costs) / costs.length : null,
    cost_days_missing: rows.length - costs.length,
    days: new Set(rows.map((r) => r.date)).size,
  };
}

const ratio = (a, b) => (a === null || b === null || b === 0 ? null : a / b);

export function summarize(records, services = null, start = null, end = null) {
  const rows = records.filter((r) =>
    (!services || !services.length || services.includes(r.service)) &&
    (!start || r.date >= start) && (!end || r.date <= end));
  const days = [...new Set(rows.map((r) => r.date))].sort();

  // Trend windows: last N days vs the N days before, N = 7 or half the range.
  const w = Math.min(TREND_WINDOW_DAYS, Math.floor(days.length / 2));
  const recentDays = new Set(w ? days.slice(-w) : []);
  const priorDays = new Set(w ? days.slice(-2 * w, -w) : []);

  const byService = new Map();
  for (const r of rows) {
    if (!byService.has(r.service)) byService.set(r.service, []);
    byService.get(r.service).push(r);
  }

  const serviceRows = [];
  const alerts = [];
  for (const svc of [...byService.keys()].sort()) {
    const srows = byService.get(svc);
    const total = agg(srows);
    const recent = agg(srows.filter((r) => recentDays.has(r.date)));
    const prior = agg(srows.filter((r) => priorDays.has(r.date)));
    const trend = {
      error_rate_ratio: ratio(recent.error_rate, prior.error_rate),
      p95_ratio: ratio(recent.p95_ms, prior.p95_ms),
      cost_ratio: ratio(recent.cost_per_row, prior.cost_per_row),
    };
    const reasons = [];
    let status = "ok";
    if (trend.error_rate_ratio && trend.error_rate_ratio >= ERROR_RATE_RATIO_ALERT && recent.error_rate >= ERROR_RATE_FLOOR) {
      reasons.push(`error rate ${pct(prior.error_rate)} → ${pct(recent.error_rate)}`);
      status = "alert";
    }
    if (trend.p95_ratio && trend.p95_ratio >= P95_RATIO_ALERT) {
      reasons.push(`p95 ${Math.round(prior.p95_ms)} → ${Math.round(recent.p95_ms)} ms`);
      status = "alert";
    }
    if (trend.cost_ratio && trend.cost_ratio >= COST_RATIO_WATCH) {
      reasons.push(`daily spend $${Math.round(prior.cost_per_row)} → $${Math.round(recent.cost_per_row)}`);
      if (status !== "alert") status = "watch";
    }
    if (reasons.length) {
      alerts.push({ service: svc, status, reasons, since: status === "alert" ? onset(srows) : null });
    }

    const series = [...srows].sort((a, b) => (a.date < b.date ? -1 : 1)).map((r) => ({
      date: r.date, requests: r.requests, errors: r.errors,
      error_rate: r.requests ? r.errors / r.requests : null,
      p95_ms: r.p95_ms, cost_usd: r.cost_usd,
    }));
    serviceRows.push({
      service: svc,
      region: mode(srows.map((r) => r.region)),
      ...total,
      cost_per_million: total.requests ? (total.cost_usd / total.requests) * 1e6 : null,
      recent, prior, trend, status, reasons, series,
    });
  }

  // Spend per day = sum of each service's average daily cost, so a missing or
  // invalid row for one service doesn't read as a drop in total spend.
  const spend = (win) => {
    const vals = serviceRows.map((s) => s[win].cost_per_row).filter((v) => v !== null);
    return vals.length ? Math.round(sum(vals) * 100) / 100 : null;
  };

  alerts.sort((a, b) => (a.status === "alert") === (b.status === "alert")
    ? (a.service < b.service ? -1 : 1)
    : a.status === "alert" ? -1 : 1);

  return {
    range: { start: days[0] ?? null, end: days.at(-1) ?? null, days: days.length },
    window_days: w,
    overall: agg(rows),
    recent: agg(rows.filter((r) => recentDays.has(r.date))),
    prior: agg(rows.filter((r) => priorDays.has(r.date))),
    spend_per_day: { recent: spend("recent"), prior: spend("prior") },
    alerts,
    services: serviceRows,
    daily: days.map((d) => {
      const a = agg(rows.filter((r) => r.date === d));
      return { date: d, requests: a.requests, errors: a.errors, error_rate: a.error_rate, cost_usd: a.cost_usd };
    }),
  };
}

function mode(vals) {
  const counts = new Map();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null, n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

/**
 * First day of the current run where error rate or p95 left its normal band
 * (above 1.5x the median error rate, or 1.25x the median p95, of the first half of the data).
 */
function onset(srows) {
  const sorted = [...srows].sort((a, b) => (a.date < b.date ? -1 : 1));
  const base = sorted.slice(0, Math.max(Math.floor(sorted.length / 2), 1));
  const erMed = median(base.filter((r) => r.requests).map((r) => r.errors / r.requests));
  const p95Med = median(base.filter((r) => r.p95_ms !== null).map((r) => r.p95_ms));
  let start = null;
  for (const r of sorted) {
    const er = r.requests ? r.errors / r.requests : 0;
    const bad = (erMed && er > 1.5 * erMed) || (p95Med && r.p95_ms !== null && r.p95_ms > 1.25 * p95Med);
    if (bad) start = start || r.date;
    else start = null;
  }
  return start;
}
