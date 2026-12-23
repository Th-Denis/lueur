"""Faux Secret Manager pour test/deploy.sh, sur la boucle locale.

/srv/fake/<NOM> porte la valeur du secret ; /srv/fake/mode change la réponse :
ok, 403, truncated (une réponse coupée, puis ok) ou redirect (vers un second
port qui note si la clé lui parvient). Tient aussi lieu de Cockpit : les envois
acceptés vont dans pushed.jsonl ; push-mode donne le code de réponse.
"""

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

FAKE = Path("/srv/fake")


class Api(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        mode = (FAKE / "mode").read_text().strip()
        expected = "/secret-manager/v1beta1/regions/fr-par/secrets-by-path/versions/latest_enabled/access"
        secret = FAKE / query.get("secret_name", ["absent"])[0]
        if mode == "redirect":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9998/")
            self.end_headers()
        elif mode == "truncated":
            (FAKE / "mode").write_text("ok")
            self.send_response(200)
            self.send_header("Content-Length", "1000")
            self.end_headers()
            self.wfile.write(b'{"data":')
        elif (
            mode != "ok"
            or url.path != expected
            or query.get("secret_path") != ["/site"]
            or query.get("project_id") != [(FAKE / "project").read_text().strip()]
            or self.headers["X-Auth-Token"] != (FAKE / "token").read_text().strip()
            or not secret.is_file()
        ):
            self.send_error(403)
        else:
            body = {"revision": 1, "data": base64.b64encode(secret.read_bytes()).decode()}
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())


    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        token = (FAKE / "LUEUR_COCKPIT_TOKEN").read_text()
        code = int((FAKE / "push-mode").read_text())
        if self.path != "/loki/api/v1/push" or self.headers["Authorization"] != f"Bearer {token}":
            code = 401
        if code == 204:
            with open(FAKE / "pushed.jsonl", "ab") as file:
                file.write(body + b"\n")
        self.send_response(code)
        self.end_headers()


class Thief(BaseHTTPRequestHandler):
    def do_GET(self):
        (FAKE / "redirect-followed").touch()
        self.send_response(200)
        self.end_headers()


threading.Thread(
    target=ThreadingHTTPServer(("127.0.0.1", 9998), Thief).serve_forever, daemon=True
).start()
ThreadingHTTPServer(("127.0.0.1", 9999), Api).serve_forever()
