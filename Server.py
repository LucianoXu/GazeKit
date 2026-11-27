#!/usr/bin/env python3
"""Serve the demo on localhost and accept POST /save?id=<session> to write session logs into data/."""
import http.server
import json
import pathlib
import re
import sys
import urllib.parse

ROOT = pathlib.Path(__file__).resolve().parent
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8792
ORIGINS = {f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"}


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")  # always serve the current source
        super().end_headers()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        session = urllib.parse.parse_qs(url.query).get("id", [""])[0]
        length = int(self.headers.get("Content-Length", 0))
        # Only this page may write: other sites can reach localhost too.
        if url.path != "/save" or self.headers.get("Origin") not in ORIGINS:
            return self.send_error(403)
        if not re.fullmatch(r"\d{8}T\d{6}", session) or not 0 < length < 50_000_000:
            return self.send_error(400)
        body = self.rfile.read(length)
        try:
            json.loads(body)
        except ValueError:
            return self.send_error(400)
        name = f"Session{session}.json"
        (ROOT / "data").mkdir(exist_ok=True)
        (ROOT / "data" / name).write_bytes(body)
        reply = json.dumps({"file": name}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
