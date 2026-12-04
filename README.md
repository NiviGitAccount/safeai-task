# Service health: morning view

A one-page dashboard for an operations lead with ten minutes. It opens on the
one question that matters: **is anything getting worse, and where do I start?**

**Live:** https://usage-dashboard-50ac.onrender.com (free tier: the first load after it's been idle takes 30–60 s to wake up)

![Dashboard on first open: search flagged as degrading since Oct 21, with KPIs, the services table, daily charts and data notes](docs/screenshot.png)

```bash
npm start                # then open http://localhost:8000
```

Node 20+ and nothing else: zero dependencies, so no `npm install` and no build step. Use `PORT=9000 npm start` to change the port.

```bash
npm test                 # 17 tests (node:test): cleaning rules, summary logic, the real file, the API
```

### Deploy

`render.yaml` is a Render Blueprint. In Render, choose **New → Blueprint**, pick this repo, then Apply.
It runs `npm start` on Render's `$PORT` and redeploys on every push to `main`.

## What's on the page

From top to bottom, in the order you'd read it:

1. **Needs attention.** A banner the page fills in on its own. Today it says
   `search`: its error rate went from 0.84% to 2.70% and p95 latency from 336 to 1105 ms,
   degrading since Oct 21. The detail charts open on that service by default.
2. **Three numbers.**
   - Error rate over the last 7 days vs the 7 before, with the count of failed requests.
   - Spend per day over the last 7 days vs the 7 before, plus the total for the range.
   - How many services need attention ("1 of 8, start with search").
3. **Services table.** One row per service: requests/day, error rate, p95 and spend (each with
   its change vs the prior week), **$ per 1M requests** (reports costs ~$4.5k per million,
   about 50× notifications), and a daily error-rate sparkline. Sortable; click a row for detail.
4. **Daily detail.** Error rate, p95 and spend as three separate charts (no dual axes), with hover
   tooltips. Gaps in the data show as gaps with a dotted marker instead of being drawn through.
5. **Data notes.** Every row the cleaner changed, and why.

Filters: service chips (multi-select), from/to dates, and a search box on the table. The filter
state is kept in the URL, so a view can be bookmarked or pasted into Slack.

### Why "last 7 days vs the 7 before"

Traffic roughly halves at weekends. Comparing whole weeks keeps the weekday/weekend mix
equal on both sides, so the weekly dip doesn't show up as a "change". If the selected range is
shorter than 14 days, the window shrinks to half the range.

### What counts as "needs attention"

These thresholds are at the top of `src/usage.js`:
- error rate up ≥ 1.5× **and** at least 0.5% now (so 0.01% → 0.02% doesn't page anyone)
- p95 up ≥ 25%
- spend per day up ≥ 25% (shown as "watch", not "alert")

"Degrading since" is the start of the current run of days where the service sits above its own
normal band (1.5× the median error rate, or 1.25× the median p95, of the first half of the data).

## Data issues I found and what I did

The file has 241 rows: 8 services × 30 days (Oct 1–30) plus one extra.

| Issue | Rows | What I did |
|---|---|---|
| Exact duplicate | payments-api, Oct 12 (×2) | Kept one copy. |
| Service name `Payments-API` | Oct 19 | **Quarantined, not merged.** Payments-api already has an Oct 19 row, and this one has 588k requests, p95 46 ms and $147 in cost. That is web-gateway's profile (payments-api does ~90k requests), and web-gateway is the service missing Oct 19. Lower-casing the name and summing would have inflated payments-api by ~6× for that day without any warning. I don't reassign it automatically because that would be a guess, but the data note says where it probably belongs. |
| Missing day | web-gateway, Oct 19 | Reported, not filled in. Charts show a gap. Trends use per-day averages, so a missing day doesn't look like a drop. |
| Negative cost | search, Oct 9: `-130.28` | Excluded from cost figures and flagged. It is probably a sign flip (neighbouring days are ~$120–140), but I didn't guess. |
| `p95_ms: null` | media-resize Oct 5, auth-api Oct 15 | Kept the row (requests and errors are fine) and excluded it from latency only. |
| Mixed int/float cost | 3 rows | Harmless; read as numbers. |

The cleaner also drops rows with unusable dates, missing service names, negative counts or
`errors > requests`, though none of these occur in this file. Every change shows up as a data
note. The search p95 of 1389 ms on Oct 30 looks like an outlier in isolation, but it's the end of a
real 10-day climb, so it stays.

## Checking my own work

- **A bug I caught in my own code.** The first version compared week *totals* for cost, so
  web-gateway showed "+23% spend" only because its prior week was missing a day. Trends now
  compare per-day averages, and there's a regression test for it ("a missing day does not look like a cost change").
- The "supplied dataset" tests pin down what's true of the supplied file: exactly these 6 issues,
  search is the only alert and it starts Oct 21, and payments-api isn't inflated. A change to the
  cleaning rules that shifts the headline will fail a test.
- I wrote the first version in Python and then ported it to JavaScript. Before deleting the Python
  version, I ran both servers side by side and diffed their JSON on 9 requests (filters, an empty
  range, bad input). They matched exactly.
- I checked the page in headless Chromium, unfiltered and with service, date and search filters
  combined, and saw no console errors.

## Layout

```
src/server.js      HTTP server (node:http): /api/services, /api/summary, /api/issues, and the static page
src/usage.js       load → clean (with issue log) → summarize. All logic lives here, no web code.
static/index.html  The page: vanilla JS and hand-drawn SVG charts, no build step
data/              The supplied dataset, unmodified
test/              node:test
```

API: `GET /api/summary?service=search,ledger&from=2026-10-20&to=2026-10-30`. Bad dates,
unknown services, or `from > to` return 400 with a message.

## What I'd change next

- **Store the data in a real database instead of a JSON file loaded at start-up.** With
  daily ingest, the cleaning rules would run at write time, and quarantined rows would
  go to a review queue where someone confirms "yes, that's web-gateway" with one click. Today a
  human can only read the note.
- **Alert thresholds per service.** One global rule happens to work for these eight services,
  but reports (p95 ~950 ms, ~1% errors) and web-gateway (46 ms, 0.1%) have very different normal
  levels. I'd derive each service's band from its own history, as `since` already does.
- **Error budgets / SLOs.** "2.7% errors" means more to the reader against a target ("burned
  60% of the month's budget in 10 days").
- p95 across services is a request-weighted mean of daily p95s, which is an approximation. With
  raw latency histograms I'd compute true percentiles.

## Where I stopped

Core and all three stretches are done (date range, search, the "needs attention" banner, tests).
The page isn't tuned for phones beyond basic wrapping, and it has no auth. I built it with
Claude Code, not Codex.
