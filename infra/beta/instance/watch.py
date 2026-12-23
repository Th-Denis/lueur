#!/usr/bin/env python3
"""Envoie à Cockpit les journaux de l'instance et son état (ADR 0057).

Lancé chaque minute par l'unité `lueur-watch`, sans droits root. À chaque passage :

1. les nouvelles lignes du journal système utiles à une enquête (site, proxys,
   unités de Lueur, connexions SSH) ;
2. un signe de vie, puis une ligne par problème constaté.

Les alertes sont évaluées PAR COCKPIT (cockpit/alerts.yaml) : une instance morte,
coupée du réseau ou muette se remarque aussi, puisque le signe de vie manque.

Rien n'est perdu si Cockpit ne répond pas : la position dans le journal n'avance
qu'après un envoi accepté. Bibliothèque standard seulement.

Règle 5 : les adresses IP et les paramètres d'adresse web sont retirés ici, sauf
pour SSH. Caddy écrit par exemple l'IP d'un visiteur qui coupe un téléchargement.
"""

import http.client
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HOUR = 3600
# Dernière réussite tolérée de chaque tâche. L'unité systemd touche ce fichier
# après un succès seulement (ExecStartPost).
DONE_DIR = Path("/var/lib/lueur")
TASKS = {
    "backup": 26 * HOUR,
    "audit": HOUR,
    "maintenance": 2.5 * HOUR,
    # Toutes les 10 minutes : un passage manqué, par exemple pendant un
    # déploiement, est normal ; deux, non.
    "notifications-dispatch": 25 * 60,
}
MAX_DISK = 0.85
# Caddy renouvelle 30 jours avant l'échéance : à 14 jours, il n'y arrive pas.
MIN_CERTIFICATE = timedelta(days=14)
MIN_KEYS = timedelta(days=14)

# Bornes d'un passage ; la suite part au suivant.
MAX_LINES = 20_000
MAX_MESSAGE = 8 * 1024
MAX_BATCH = 1024 * 1024
# Une perte définitive reste signalée assez longtemps pour déclencher l'alerte.
LOSS_REPORTED = 10 * 60
CONTAINERS = "lueur-beta-"
SSH = {"sshd", "sshd-session"}
IPV4 = re.compile(r"\d{1,3}(?:\.\d{1,3}){3}")
# Motif large, vérifié ensuite ; borné, pour rester rapide sur une ligne immense.
IPV6 = re.compile(r"(?<![0-9A-Fa-f:])[0-9A-Fa-f:]{2,45}")
FIELDS = "MESSAGE,CONTAINER_NAME,UNIT,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER"


class PushError(Exception):
    """Envoi impossible. Message sans adresse ni réponse."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse les redirections : urllib renverrait le jeton au nouvel hôte."""

    def redirect_request(self, *_args, **_kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def push(configuration, streams):
    """Envoie des lignes : {(source, problème): [[date en ns, texte], …]}."""
    body = [
        {
            "stream": {"job": "lueur", "source": source} | ({"problem": problem} if problem else {}),
            "values": values,
        }
        for (source, problem), values in streams.items()
    ]
    request = urllib.request.Request(
        configuration["url"] + "/loki/api/v1/push",
        data=json.dumps({"streams": body}).encode(),
        headers={
            "Authorization": f"Bearer {configuration['token']}",
            "Content-Type": "application/json",
        },
    )
    try:
        with _OPENER.open(request, timeout=10):
            pass
    except urllib.error.HTTPError as error:
        raise PushError(f"HTTP {error.code}") from None
    except (OSError, http.client.HTTPException):
        raise PushError("injoignable") from None


def source_of(record):
    """D'où vient une ligne du journal, ou None si elle ne doit pas partir."""
    container = record.get("CONTAINER_NAME")
    if isinstance(container, str):
        if container.startswith(CONTAINERS):
            return container.removeprefix(CONTAINERS).rsplit("-", 1)[0]
        return None
    if record.get("SYSLOG_IDENTIFIER") in SSH:
        return "ssh"
    unit = record.get("UNIT") or record.get("_SYSTEMD_UNIT")
    # Pas nos propres lignes : trois par minute, déjà résumées par le signe de vie.
    if isinstance(unit, str) and unit.startswith("lueur-") and "lueur-watch" not in unit:
        return "system"
    return None


def anonymize(text):
    """Retire adresses IP et paramètres d'adresse web (codes, jetons)."""

    def hide(match):
        found = match[0]
        # Un « : » de ponctuation peut coller à l'adresse, d'un côté ou de l'autre.
        for text in (found, found[1:], found[:-1], found[1:-1]) if ":" in found else ():
            try:
                ipaddress.ip_address(text)
                return found.replace(text, "[ip]")
            except ValueError:
                pass
        return found  # Une heure, par exemple : « 16:24:00 ».

    text = IPV6.sub(hide, IPV4.sub("[ip]", text))
    return re.sub(r"\?[^\s\"']+", "?[retiré]", text)


def message_of(record, source):
    """Texte à envoyer. journalctl donne une liste d'octets s'il n'est pas en UTF-8."""
    message = record.get("MESSAGE")
    if isinstance(message, list):
        message = bytes(message).decode("utf-8", "replace")
    if not isinstance(message, str):
        return ""
    # Avant de couper : une adresse tronquée ne serait plus reconnue.
    return (message if source == "ssh" else anonymize(message))[:MAX_MESSAGE]


def ship_journal(configuration, state):
    """Envoie les nouvelles lignes. Renvoie False s'il en manque ou s'il en reste."""
    cursor = state.read_text(encoding="utf-8") if state.is_file() else ""
    position = f"--after-cursor={cursor}" if cursor else "--since=-1h"
    process = subprocess.Popen(
        # --all : sinon, une ligne de plus de 4 Kio est remplacée par « null ».
        ["journalctl", "--all", "--output=json", f"--output-fields={FIELDS}", "--quiet", position],
        stdout=subprocess.PIPE,
    )
    complete = True
    streams, size, count = {}, 0, 0

    def flush():
        nonlocal complete, streams, size
        if streams:
            try:
                push(configuration, streams)
            except PushError as error:
                # 400 : lignes refusées pour toujours (trop anciennes). Les garder
                # bloquerait toutes les suivantes. Les autres erreurs passent.
                if str(error) != "HTTP 400":
                    raise
                print("Lignes refusées par Cockpit, abandonnées.", file=sys.stderr)
                complete = False
        temporary = state.with_suffix(".new")
        temporary.write_text(cursor, encoding="utf-8")
        os.replace(temporary, state)
        streams, size = {}, 0

    try:
        for line in process.stdout:
            count += 1
            try:
                record = json.loads(line)
                cursor = record["__CURSOR"]
                source = source_of(record)
                message = message_of(record, source) if source else ""
                stamp = f"{int(record['__REALTIME_TIMESTAMP'])}000"
            except (ValueError, TypeError, KeyError):
                # Une ligne étrange ne doit pas retenir toutes les suivantes.
                complete = False
                continue
            if message:
                streams.setdefault((source, None), []).append([stamp, message])
                size += len(message) + 100
            if size > MAX_BATCH:
                flush()
            if count == MAX_LINES:
                print("Trop de lignes : la suite au prochain passage.", file=sys.stderr)
                break
        flush()
        if count == MAX_LINES:
            return False
        if process.wait() != 0:
            print("Journal illisible.", file=sys.stderr)
            complete = False
            if count == 0:
                # Position refusée : la garder bloquerait tous les passages.
                state.unlink(missing_ok=True)
    finally:
        process.stdout.close()
        process.kill()
        process.wait()
    return complete


def site_problems(host):
    """Le site répond-il en HTTPS, par Caddy et HAProxy, avec un bon certificat ?"""
    try:
        context = ssl.create_default_context()
        with socket.create_connection(("127.0.0.1", 443), timeout=10) as raw:
            with context.wrap_socket(raw, server_hostname=host) as connection:
                expiry = ssl.cert_time_to_seconds(connection.getpeercert()["notAfter"])
                request = f"GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
                connection.sendall(request.encode())
                status = connection.recv(12).split(b" ")[-1]
    except ssl.SSLCertVerificationError:
        return ["certificate"]
    except (OSError, ValueError, KeyError):
        return ["site"]
    problems = [] if status[:1] in (b"2", b"3") else ["site"]
    if expiry - time.time() < MIN_CERTIFICATE.total_seconds():
        problems.append("certificate")
    return problems


def find_problems(configuration):
    """Noms des problèmes constatés : les seuls détails qui partent en alerte."""
    problems = site_problems(configuration["host"])
    for task, limit in TASKS.items():
        try:
            late = time.time() - (DONE_DIR / task).stat().st_mtime > limit
        except FileNotFoundError:
            late = True  # Jamais réussie, ou pas encore réglée.
        if late:
            problems.append(task)
    disk = shutil.disk_usage("/")
    if disk.used / disk.total > MAX_DISK:
        problems.append("disk")
    today = datetime.now(timezone.utc).date()
    if date.fromisoformat(configuration["keys_expire_on"]) - today < MIN_KEYS:
        problems.append("keys")
    return problems


def main():
    """Un passage. Le signe de vie part même si l'envoi des journaux échoue."""
    credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
    configuration = json.loads((credentials / "cockpit").read_text(encoding="utf-8"))
    problems = find_problems(configuration)
    state = Path(os.environ["STATE_DIRECTORY"])
    lost = state / "lost"
    try:
        if not ship_journal(configuration, state / "cursor"):
            lost.touch()
    except (PushError, OSError, ValueError) as error:
        # Rien de perdu, tout repartira : signalé pour ce passage seulement.
        print(f"Journaux non envoyés : {type(error).__name__}", file=sys.stderr)
        problems.append("logs")
    else:
        if lost.exists() and time.time() - lost.stat().st_mtime < LOSS_REPORTED:
            problems.append("logs")
    now = str(time.time_ns())
    streams = {("watch", None): [[now, "vivant"]]}
    streams |= {("watch", problem): [[now, problem]] for problem in problems}
    push(configuration, streams)


if __name__ == "__main__":
    try:
        main()
    except PushError as error:
        sys.exit(f"ERREUR : Cockpit, {error}")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
