"""A portable notebook for the real-worker test. Only /data follows a move."""

import json
import sqlite3
from html import escape
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from string import Template
from urllib.parse import parse_qs
from uuid import uuid4


class Notebook(HTTPServer):
    def __init__(self, address, directory):
        super().__init__(address, Handler)
        self.instance = uuid4().hex
        self.file = directory / "note.txt"
        self.db = sqlite3.connect(directory / "notes.sqlite")
        # Leave acknowledged changes in a live WAL when the worker is killed.
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA wal_autocheckpoint=0")
        self.db.execute("CREATE TABLE IF NOT EXISTS notes (note TEXT NOT NULL)")

    def save(self, note):
        with self.db:
            self.db.execute("INSERT INTO notes VALUES (?)", (note,))
            temp = self.file.with_suffix(".tmp")
            temp.write_text(note, encoding="utf-8")
            temp.replace(self.file)

    def state(self):
        latest = self.db.execute("SELECT note FROM notes ORDER BY rowid DESC LIMIT 1").fetchone()
        return {
            "instance": self.instance,
            "file": self.file.read_text(encoding="utf-8") if self.file.exists() else "",
            "sqlite": latest[0] if latest else "",
            "count": self.db.execute("SELECT COUNT(*) FROM notes").fetchone()[0],
        }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, text, mime):
        body = text.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/state":
            self.respond(json.dumps(self.server.state()), "application/json")
        elif self.path == "/notebook.js":
            self.respond('document.body.dataset.assets = "ready"', "text/javascript")
        elif self.path == "/":
            self.page()
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path not in ("/save", "/"):
            return self.send_error(404)
        if self.headers.get_content_type() != "application/x-www-form-urlencoded":
            return self.send_error(415)
        size = self.headers.get("Content-Length", "")
        if not size.isdecimal() or len(size) > 4 or int(size) > 4096:
            return self.send_error(413)
        try:
            data = self.rfile.read(int(size)).decode("utf-8")
            fields = parse_qs(data, strict_parsing=True, errors="strict", max_num_fields=1)
            note = fields["note"][0]
            if not note.strip() or len(note) > 180 or not note.isprintable():
                raise ValueError
        except (KeyError, ValueError):
            return self.send_error(400)
        self.server.save(note)
        self.page()

    def page(self):
        state = self.server.state()
        html = PAGE.substitute(
            count=state["count"],
            rows="row" if state["count"] == 1 else "rows",
            file=escape(state["file"]) or "No note yet",
            sqlite=escape(state["sqlite"]) or "No note yet",
        )
        self.respond(html, "text/html")


PAGE = Template("""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Field notes</title>
<style>
* { box-sizing:border-box }
body { margin:0; background:#f6f5ef; color:#172e28; font:16px/1.5 system-ui,sans-serif }
main { width:min(90%,620px); margin:clamp(24px,10vh,95px) auto }
header,form,section { display:flex; align-items:center; gap:12px }
header { justify-content:space-between; padding-bottom:18px; border-bottom:1px solid #cbd5cc }
h1 { margin:0; font:normal clamp(30px,6vw,46px)/1.2 Georgia,serif; letter-spacing:-1px }
label,b,small { font-size:13px; font-weight:600 }
small { color:#2c5f4c; background:#e1ebdc; padding:6px 12px; border-radius:1em }
label { display:block; margin:28px 0 8px }
input,button { font:inherit; padding:13px 16px; border-radius:10px }
input { min-width:0; flex:1; background:white; color:inherit; border:1px solid #b5c3ba }
button { border:0; color:white; background:#1b624e; cursor:pointer; font-weight:600 }
button:hover { background:#12483a }
article { background:#fff; border:1px solid #d7ddd4; border-radius:14px; margin-top:24px; padding:0 22px }
section { padding:20px 0; align-items:baseline }
section+section { border-top:1px solid #e6e9e3 }
b { color:#537167; min-width:72px }
output { overflow-wrap:anywhere }
</style></head><body><main>
<header><h1>Field notes</h1><small><span id="count">$count</span> SQLite $rows</small></header>
<label for="note">Write a note</label>
<form method="post" action="/save">
<input id="note" name="note" placeholder="Remember this…" maxlength="180" required>
<button type="submit">Save</button></form>
<script src="/notebook.js"></script>
<article>
<section><b>File</b><output id="file">$file</output></section>
<section><b>SQLite</b><output id="sqlite">$sqlite</output></section>
</article></main></body></html>""")


if __name__ == "__main__":
    with Notebook(("127.0.0.1", 8080), Path("/data")) as app:
        app.serve_forever()
