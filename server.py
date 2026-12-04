"""Tiny JSON API + static page. Standard library only.

    python3 server.py            # http://localhost:8000
    PORT=9000 python3 server.py

GET /api/services                      -> service names + data range
GET /api/summary?service=a,b&from=YYYY-MM-DD&to=YYYY-MM-DD
GET /api/issues                        -> what the cleaner changed and why
"""

import json
import os
from datetime import date
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, parse_qs

import usage

ROOT = Path(__file__).parent
DATA_FILE = os.environ.get("DATA_FILE", ROOT / "data" / "service-usage.json")

RECORDS, ISSUES = usage.clean(usage.load(DATA_FILE))
SERVICES = sorted({r.service for r in RECORDS})
DATES = sorted({r.date for r in RECORDS})


def _date_param(qs, key):
    v = (qs.get(key) or [""])[0].strip()
    if not v:
        return None
    date.fromisoformat(v)  # raises ValueError -> 400
    return v


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT / "static"), **kw)

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        qs = parse_qs(url.query)
        if url.path == "/api/services":
            return self._json({"services": SERVICES, "start": DATES[0], "end": DATES[-1]})
        if url.path == "/api/issues":
            return self._json({"issues": ISSUES})
        if url.path == "/api/summary":
            wanted = [s for s in ",".join(qs.get("service", [])).split(",") if s]
            unknown = [s for s in wanted if s not in SERVICES]
            if unknown:
                return self._json({"error": f"unknown service(s): {', '.join(unknown)}"}, 400)
            try:
                start, end = _date_param(qs, "from"), _date_param(qs, "to")
            except ValueError:
                return self._json({"error": "dates must be YYYY-MM-DD"}, 400)
            if start and end and start > end:
                return self._json({"error": "'from' is after 'to'"}, 400)
            return self._json(usage.summarize(RECORDS, wanted or None, start, end))
        if url.path.startswith("/api/"):
            return self._json({"error": "not found"}, 404)
        return super().do_GET()

    def log_request(self, code="-", size="-"):  # keep the console quiet except errors
        if str(getattr(code, "value", code))[:1] in "45":
            super().log_request(code, size)


def main():
    port = int(os.environ.get("PORT", 8000))
    print(f"Loaded {len(RECORDS)} rows for {len(SERVICES)} services ({DATES[0]} – {DATES[-1]}); "
          f"{len(ISSUES)} data notes.")
    print(f"Dashboard: http://localhost:{port}")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
