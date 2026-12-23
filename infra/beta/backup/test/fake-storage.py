"""Faux Supabase Storage : /files/$SITE/<nom>, jeton attendu dans le fichier token."""

import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DATA = Path("/files") / os.environ["SITE"]
READ = "/storage/v1/object/authenticated/item-media/"
WRITE = "/storage/v1/object/item-media/"


class Storage(BaseHTTPRequestHandler):
    def answer(self, code, body=b""):
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def allowed(self):
        token = (DATA / "token").read_text()
        return self.headers["apikey"] == token and self.headers["Authorization"] == f"Bearer {token}"

    def do_GET(self):
        path = DATA / self.path.removeprefix(READ)
        if not self.allowed() or not self.path.startswith(READ) or not path.is_file():
            # Suppression pendant la sauvegarde : attend que le test la fasse.
            if (DATA.parent / "race").exists():
                (DATA.parent / "requested").touch()
                for _ in range(200):
                    if (DATA.parent / "deleted").exists():
                        break
                    time.sleep(0.1)
            return self.answer(400)
        return self.answer(200, path.read_bytes())

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if not self.allowed() or not self.path.startswith(WRITE) or self.headers["x-upsert"] != "true":
            return self.answer(403)
        path = DATA / self.path.removeprefix(WRITE)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
        return self.answer(200)

    def log_message(self, *_args):
        pass


ThreadingHTTPServer(("0.0.0.0", 80), Storage).serve_forever()
