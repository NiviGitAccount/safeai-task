import json
import threading
import unittest
import urllib.error
import urllib.request
from datetime import date, timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path

import usage

DATA = Path(__file__).resolve().parent.parent / "data" / "service-usage.json"


def row(d, service="svc", requests=1000, errors=10, p95=100, cost=10.0, region="r1"):
    return {"date": d, "service": service, "region": region, "requests": requests,
            "errors": errors, "p95_ms": p95, "cost_usd": cost}


def days(n, start="2026-10-01"):
    s = date.fromisoformat(start)
    return [(s + timedelta(days=i)).isoformat() for i in range(n)]


def kinds(issues):
    return [i["kind"] for i in issues]


class CleanTests(unittest.TestCase):
    def test_exact_duplicate_is_collapsed(self):
        recs, issues = usage.clean([row("2026-10-01"), row("2026-10-01")])
        self.assertEqual(len(recs), 1)
        self.assertIn("duplicate", kinds(issues))

    def test_case_variant_without_conflict_is_normalised(self):
        recs, issues = usage.clean([row("2026-10-01", "svc"), row("2026-10-02", " SVC ")])
        self.assertEqual({r.service for r in recs}, {"svc"})
        self.assertEqual(len(recs), 2)
        self.assertIn("service_name", kinds(issues))

    def test_case_variant_that_collides_is_quarantined_not_summed(self):
        raw = [row("2026-10-01", "a", requests=100), row("2026-10-02", "a", requests=100),
               row("2026-10-01", "b", requests=5000), row("2026-10-02", "A", requests=5200)]
        recs, issues = usage.clean(raw)
        a = [r for r in recs if r.service == "a"]
        self.assertEqual([r.requests for r in a], [100, 100])  # the 5200 row is not merged in
        q = [i for i in issues if i["kind"] == "quarantined_row"]
        self.assertEqual(len(q), 1)
        self.assertIn("looks like b", q[0]["detail"])  # b is missing that day and has similar volume

    def test_negative_cost_is_excluded_not_guessed(self):
        recs, issues = usage.clean([row("2026-10-01", cost=-50.0), row("2026-10-02", cost=10.0)])
        self.assertIsNone(recs[0].cost_usd)
        self.assertIn("invalid_cost", kinds(issues))
        self.assertEqual(usage.summarize(recs)["overall"]["cost_usd"], 10.0)

    def test_missing_p95_is_excluded_from_latency_only(self):
        recs, _ = usage.clean([row("2026-10-01", p95=None, requests=1000), row("2026-10-02", p95=200)])
        s = usage.summarize(recs)["overall"]
        self.assertEqual(s["p95_ms"], 200)
        self.assertEqual(s["requests"], 2000)

    def test_unusable_rows_are_dropped_with_a_reason(self):
        recs, issues = usage.clean([row("not-a-date"), row("2026-10-01", errors=5000, requests=10),
                                    row("2026-10-01", requests="12"), "junk", row("2026-10-02")])
        self.assertEqual(len(recs), 1)
        self.assertEqual(kinds(issues).count("dropped_row"), 4)

    def test_missing_days_are_reported(self):
        recs, issues = usage.clean([row(d, "a") for d in days(3)] + [row(days(3)[0], "b"), row(days(3)[2], "b")])
        gaps = [i["detail"] for i in issues if i["kind"] == "missing_day"]
        self.assertEqual(gaps, ["b has no data for 2026-10-02"])


class SummaryTests(unittest.TestCase):
    def test_flags_a_service_whose_errors_and_latency_jump(self):
        raw = []
        for i, d in enumerate(days(14)):
            raw.append(row(d, "steady", errors=10, p95=100))
            bad = i >= 7
            raw.append(row(d, "worse", errors=40 if bad else 10, p95=300 if bad else 100))
        s = usage.summarize(usage.clean(raw)[0])
        self.assertEqual([a["service"] for a in s["alerts"]], ["worse"])
        self.assertEqual(s["alerts"][0]["since"], days(14)[7])

    def test_a_missing_day_does_not_look_like_a_cost_change(self):
        # Regression: comparing window *totals* made a 6-day window look cheaper.
        raw = [row(d, cost=100.0) for d in days(14) if d != days(14)[3]]
        s = usage.summarize(usage.clean(raw)[0])
        self.assertAlmostEqual(s["services"][0]["trend"]["cost_ratio"], 1.0)
        self.assertEqual(s["alerts"], [])

    def test_filters(self):
        raw = [row(d, svc) for d in days(10) for svc in ("a", "b")]
        recs = usage.clean(raw)[0]
        s = usage.summarize(recs, ["a"], "2026-10-03", "2026-10-05")
        self.assertEqual([x["service"] for x in s["services"]], ["a"])
        self.assertEqual(s["range"], {"start": "2026-10-03", "end": "2026-10-05", "days": 3})
        self.assertEqual(s["window_days"], 1)


class RealDatasetTests(unittest.TestCase):
    """Pins down what we found in the supplied file, so a change to the cleaner
    that alters the headline numbers fails loudly."""

    @classmethod
    def setUpClass(cls):
        cls.recs, cls.issues = usage.clean(usage.load(DATA))
        cls.summary = usage.summarize(cls.recs)

    def test_eight_services_one_row_per_day(self):
        self.assertEqual(len({r.service for r in self.recs}), 8)
        self.assertEqual(len({(r.date, r.service) for r in self.recs}), len(self.recs))

    def test_known_issues_are_reported(self):
        self.assertEqual(sorted(kinds(self.issues)), sorted([
            "missing_p95", "missing_p95", "invalid_cost", "duplicate", "missing_day", "quarantined_row"]))

    def test_search_is_the_only_alert(self):
        alerts = self.summary["alerts"]
        self.assertEqual([a["service"] for a in alerts], ["search"])
        self.assertEqual(alerts[0]["since"], "2026-10-21")

    def test_mislabelled_row_does_not_inflate_payments(self):
        pay = next(s for s in self.summary["services"] if s["service"] == "payments-api")
        self.assertEqual(pay["days"], 30)
        self.assertLess(pay["requests"] / pay["days"], 100_000)


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import server
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            return e.code, json.load(e)

    def test_summary_with_filters(self):
        status, body = self.get("/api/summary?service=search,ledger&from=2026-10-20&to=2026-10-30")
        self.assertEqual(status, 200)
        self.assertEqual([s["service"] for s in body["services"]], ["ledger", "search"])
        self.assertEqual(body["range"]["days"], 11)

    def test_bad_input_is_a_400(self):
        self.assertEqual(self.get("/api/summary?from=yesterday")[0], 400)
        self.assertEqual(self.get("/api/summary?service=nope")[0], 400)
        self.assertEqual(self.get("/api/summary?from=2026-10-10&to=2026-10-01")[0], 400)

    def test_page_is_served(self):
        with urllib.request.urlopen(self.base + "/") as r:
            self.assertIn(b"Service health", r.read())


if __name__ == "__main__":
    unittest.main()
