// Tiny JSON API + static page. Node standard library only.
//
//   npm start                 # http://localhost:8000
//   PORT=9000 npm start
//
// GET /api/services                      -> service names + data range
// GET /api/summary?service=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD
// GET /api/issues                        -> what the cleaner changed and why

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { load, clean, summarize, isIsoDate } from "./usage.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_DIR = path.join(ROOT, "static");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

export function createApp(dataFile = process.env.DATA_FILE || path.join(ROOT, "data", "service-usage.json")) {
  const { records, issues } = clean(load(dataFile));
  const services = [...new Set(records.map((r) => r.service))].sort();
  const dates = [...new Set(records.map((r) => r.date))].sort();

  const json = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };

  function api(url, res) {
    if (url.pathname === "/api/services") return json(res, 200, { services, start: dates[0], end: dates.at(-1) });
    if (url.pathname === "/api/issues") return json(res, 200, { issues });
    if (url.pathname === "/api/summary") {
      const wanted = url.searchParams.getAll("service").join(",").split(",").map((s) => s.trim()).filter(Boolean);
      const unknown = wanted.filter((s) => !services.includes(s));
      if (unknown.length) return json(res, 400, { error: `unknown service(s): ${unknown.join(", ")}` });
      const from = url.searchParams.get("from")?.trim() || null;
      const to = url.searchParams.get("to")?.trim() || null;
      if ((from && !isIsoDate(from)) || (to && !isIsoDate(to))) return json(res, 400, { error: "dates must be YYYY-MM-DD" });
      if (from && to && from > to) return json(res, 400, { error: "'from' is after 'to'" });
      return json(res, 200, summarize(records, wanted.length ? wanted : null, from, to));
    }
    return json(res, 404, { error: "not found" });
  }

  async function staticFile(url, res) {
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = path.resolve(STATIC_DIR, rel);
    if (!file.startsWith(STATIC_DIR + path.sep)) return json(res, 404, { error: "not found" }); // no ../ escapes
    try {
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    const done = url.pathname.startsWith("/api/") ? api(url, res) : staticFile(url, res);
    Promise.resolve(done).catch((err) => {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    });
  });
  return { server, records, issues, services, dates };
}

// Run directly: `node src/server.js`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, records, issues, services, dates } = createApp();
  const port = Number(process.env.PORT) || 8000;
  server.listen(port, "0.0.0.0", () => {
    console.log(`Loaded ${records.length} rows for ${services.length} services (${dates[0]} – ${dates.at(-1)}); ${issues.length} data notes.`);
    console.log(`Dashboard: http://localhost:${port}`);
  });
}
