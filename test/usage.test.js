import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { load, clean, summarize } from "../src/usage.js";
import { createApp } from "../src/server.js";

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "service-usage.json");

const row = (date, service = "svc", { requests = 1000, errors = 10, p95 = 100, cost = 10.0, region = "r1" } = {}) =>
  ({ date, service, region, requests, errors, p95_ms: p95, cost_usd: cost });

function days(n, start = "2026-10-01") {
  const t0 = Date.parse(start + "T00:00:00Z");
  return Array.from({ length: n }, (_, i) => new Date(t0 + i * 86_400_000).toISOString().slice(0, 10));
}
const kinds = (issues) => issues.map((i) => i.kind);

describe("clean", () => {
  test("exact duplicate is collapsed", () => {
    const { records, issues } = clean([row("2026-10-01"), row("2026-10-01")]);
    assert.equal(records.length, 1);
    assert.ok(kinds(issues).includes("duplicate"));
  });

  test("case variant without a conflict is normalised", () => {
    const { records, issues } = clean([row("2026-10-01", "svc"), row("2026-10-02", " SVC ")]);
    assert.deepEqual([...new Set(records.map((r) => r.service))], ["svc"]);
    assert.equal(records.length, 2);
    assert.ok(kinds(issues).includes("service_name"));
  });

  test("case variant that collides is quarantined, not summed", () => {
    const { records, issues } = clean([
      row("2026-10-01", "a", { requests: 100 }), row("2026-10-02", "a", { requests: 100 }),
      row("2026-10-01", "b", { requests: 5000 }), row("2026-10-02", "A", { requests: 5200 }),
    ]);
    assert.deepEqual(records.filter((r) => r.service === "a").map((r) => r.requests), [100, 100]);
    const q = issues.filter((i) => i.kind === "quarantined_row");
    assert.equal(q.length, 1);
    assert.match(q[0].detail, /looks like b/); // b is missing that day and has similar volume
  });

  test("negative cost is excluded, not guessed", () => {
    const { records, issues } = clean([row("2026-10-01", "svc", { cost: -50 }), row("2026-10-02")]);
    assert.equal(records[0].cost_usd, null);
    assert.ok(kinds(issues).includes("invalid_cost"));
    assert.equal(summarize(records).overall.cost_usd, 10);
  });

  test("missing p95 is excluded from latency only", () => {
    const { records } = clean([row("2026-10-01", "svc", { p95: null }), row("2026-10-02", "svc", { p95: 200 })]);
    const s = summarize(records).overall;
    assert.equal(s.p95_ms, 200);
    assert.equal(s.requests, 2000);
  });

  test("unusable rows are dropped with a reason", () => {
    const { records, issues } = clean([
      row("not-a-date"), row("2026-10-01", "svc", { errors: 5000, requests: 10 }),
      row("2026-10-01", "svc", { requests: "12" }), "junk", row("2026-02-30"), row("2026-10-02"),
    ]);
    assert.equal(records.length, 1);
    assert.equal(kinds(issues).filter((k) => k === "dropped_row").length, 5);
  });

  test("missing days are reported", () => {
    const d = days(3);
    const { issues } = clean([...d.map((x) => row(x, "a")), row(d[0], "b"), row(d[2], "b")]);
    assert.deepEqual(issues.filter((i) => i.kind === "missing_day").map((i) => i.detail), ["b has no data for 2026-10-02"]);
  });
});

describe("summarize", () => {
  test("flags a service whose errors and latency jump", () => {
    const d = days(14);
    const raw = d.flatMap((x, i) => [
      row(x, "steady"),
      row(x, "worse", { errors: i >= 7 ? 40 : 10, p95: i >= 7 ? 300 : 100 }),
    ]);
    const s = summarize(clean(raw).records);
    assert.deepEqual(s.alerts.map((a) => a.service), ["worse"]);
    assert.equal(s.alerts[0].since, d[7]);
  });

  test("a missing day does not look like a cost change", () => {
    // Regression: comparing window *totals* made a 6-day window look cheaper.
    const d = days(14);
    const s = summarize(clean(d.filter((x) => x !== d[3]).map((x) => row(x, "svc", { cost: 100 }))).records);
    assert.ok(Math.abs(s.services[0].trend.cost_ratio - 1) < 1e-9);
    assert.deepEqual(s.alerts, []);
  });

  test("filters by service and date", () => {
    const { records } = clean(days(10).flatMap((x) => [row(x, "a"), row(x, "b")]));
    const s = summarize(records, ["a"], "2026-10-03", "2026-10-05");
    assert.deepEqual(s.services.map((x) => x.service), ["a"]);
    assert.deepEqual(s.range, { start: "2026-10-03", end: "2026-10-05", days: 3 });
    assert.equal(s.window_days, 1);
  });
});

// Pins down what we found in the supplied file, so a change to the cleaner
// that alters the headline numbers fails loudly.
describe("the supplied dataset", () => {
  const { records, issues } = clean(load(DATA));
  const summary = summarize(records);

  test("eight services, one row per service per day", () => {
    assert.equal(new Set(records.map((r) => r.service)).size, 8);
    assert.equal(new Set(records.map((r) => `${r.date}|${r.service}`)).size, records.length);
  });

  test("known issues are reported", () => {
    assert.deepEqual(kinds(issues).sort(),
      ["duplicate", "invalid_cost", "missing_day", "missing_p95", "missing_p95", "quarantined_row"]);
  });

  test("search is the only alert, starting Oct 21", () => {
    assert.deepEqual(summary.alerts.map((a) => a.service), ["search"]);
    assert.equal(summary.alerts[0].since, "2026-10-21");
  });

  test("the mislabelled row does not inflate payments-api", () => {
    const pay = summary.services.find((s) => s.service === "payments-api");
    assert.equal(pay.days, 30);
    assert.ok(pay.requests / pay.days < 100_000);
  });
});

describe("API", () => {
  let server, base;
  before(async () => {
    ({ server } = createApp(DATA));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  const get = async (p) => {
    const res = await fetch(base + p);
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
  };

  test("summary with filters", async () => {
    const { status, body } = await get("/api/summary?service=search,ledger&from=2026-10-20&to=2026-10-30");
    assert.equal(status, 200);
    assert.deepEqual(body.services.map((s) => s.service), ["ledger", "search"]);
    assert.equal(body.range.days, 11);
  });

  test("bad input is a 400", async () => {
    assert.equal((await get("/api/summary?from=yesterday")).status, 400);
    assert.equal((await get("/api/summary?service=nope")).status, 400);
    assert.equal((await get("/api/summary?from=2026-10-10&to=2026-10-01")).status, 400);
  });

  test("page is served, and paths can't escape the static folder", async () => {
    const page = await get("/");
    assert.equal(page.status, 200);
    assert.match(page.body, /Service health/);
    assert.equal((await get("/..%2Fpackage.json")).status, 404);
  });
});
