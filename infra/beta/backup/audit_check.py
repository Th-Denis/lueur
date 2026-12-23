#!/usr/bin/env python3
"""Compare le journal de sécurité à ses copies verrouillées (ADR 0056).

À lancer depuis un poste d'administration (voir README), chaque semaine et après
tout incident. Affiche les événements effacés ou modifiés en base, tels que les
copies les ont gardés : identifiants techniques seulement, ni email ni adresse IP
en clair. Ne modifie rien.

Une copie n'est PAS digne de confiance : une instance piratée peut en fabriquer, et
le verrou empêche alors de les retirer. Un nom ou un contenu piégé est donc une
anomalie de plus, nommée ; il n'arrête jamais la comparaison.
"""

import argparse
import gzip
import json
import re
import subprocess
import sys
import zlib
from collections import Counter
from datetime import datetime, timedelta, timezone

import common
from common import AUDIT_COPIED, AUDIT_NAME, AUDIT_OVERLAP, AUDIT_ROWS, BackupError, Tools
from restore import SECRETS_DIR, WORK_DIR, ask, check_memory, setting

# Une copie toutes les 15 minutes : au-delà, il en manque plusieurs.
MAX_GAP = timedelta(hours=1)
# Une copie est déposée quelques secondes après l'heure de son nom.
MAX_DELAY = timedelta(minutes=10)
# Une copie complète par jour : au-delà, au moins une manque.
MAX_AGE = timedelta(days=2)
# La base purge ses événements après un an : leur absence est alors normale.
RETENTION = timedelta(days=364)
# Verrou du bucket : avant, une ancienne version trahit un remplacement ; après,
# c'est l'expiration normale.
LOCK = timedelta(days=90)

# Bornes contre un fichier piégé. Un événement tient en moins de 400 octets.
MAX_LINE = 16 * 1024
MAX_COPY = 256 * 1024 * 1024
# Chiffré et compressé : par fichier, puis en tout, pour ne pas remplir le disque.
MAX_STORED = 64 * 1024 * 1024
MAX_DOWNLOAD = 8 * 1024 * 1024 * 1024
MAX_ROWS = 1_000_000
MAX_BAD_LINES = 20
MAX_DELETED = 100_000
MAX_SHOWN = 1_000

# Sans l'une d'elles, une copie ne protégerait pas l'événement.
COLUMNS = {"id", "created_at", "actor_id", "action", "target_id", "ip_hash"}


class Report:
    """Anomalies, classées. Les plus graves s'affichent en dernier, près du verdict."""

    KINDS = [
        "AUCUNE COPIE",
        "COPIE SUSPECTE",
        "BASE ILLISIBLE",
        "ABSENT DES COPIES",
        "COPIES CONTRADICTOIRES",
        "MODIFIÉ EN BASE",
        "EFFACÉ DE LA BASE",
    ]

    def __init__(self):
        self.findings = {kind: [] for kind in self.KINDS}

    def add(self, kind, detail):
        """Ajoute une anomalie : texte, ou événement tel que copié."""
        self.findings[kind].append(detail)

    def show(self):
        """Affiche tout, puis un compte par nature. Renvoie le total."""
        for kind, details in self.findings.items():
            for detail in details[:MAX_SHOWN]:
                # ASCII : un contenu hostile ne peut pas agir sur le terminal.
                text = detail if isinstance(detail, str) else json.dumps(detail, ensure_ascii=True)
                print(f"- {kind} : {text[:2000]}")
            if len(details) > MAX_SHOWN:
                print(f"- {kind} : … et {len(details) - MAX_SHOWN} autres")
        counts = {kind: len(details) for kind, details in self.findings.items() if details}
        for kind, count in counts.items():
            print(f"{count:>6} {kind}")
        return sum(counts.values())


def parse(line):
    """Événement d'une ligne, ou None si elle n'en est pas un."""
    try:
        event = json.loads(line)
        if not COLUMNS <= event.keys() or not re.fullmatch(common.UUID, event["id"]):
            return None
        # Valeurs simples : rien d'imbriqué ne doit atteindre les comparaisons.
        if not all(value is None or isinstance(value, (str, int)) for value in event.values()):
            return None
        # Date avec fuseau, dans des bornes où les calculs sont possibles.
        if not 2000 < created_at(event).year < 3000 or created_at(event).tzinfo is None:
            return None
        return event
    except (ValueError, TypeError, AttributeError, RecursionError):
        return None


def created_at(event):
    """Date d'un événement."""
    return datetime.fromisoformat(event["created_at"])


def read_copy(path, identity, name, report):
    """Produit les événements d'une copie. Lève ValueError si elle ne s'ouvre pas."""
    process = subprocess.Popen(
        # Clé lue sur l'entrée standard : ni fichier, ni argument.
        ["age", "--decrypt", "--identity", "-", str(path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    bad = size = 0
    try:
        try:
            process.stdin.write(f"{identity}\n".encode())
            process.stdin.close()
        except BrokenPipeError:
            pass  # age s'est déjà arrêté : la lecture échoue juste après.
        if not process.stdout.peek(1):
            raise ValueError
        with gzip.GzipFile(fileobj=process.stdout) as content:
            # Au fil de l'eau et par lignes bornées : ni bombe, ni ligne géante.
            while line := content.readline(MAX_LINE):
                size += len(line)
                event = parse(line) if line.endswith(b"\n") else None
                if event is None:
                    bad += 1
                else:
                    yield event
                if bad > MAX_BAD_LINES or size > MAX_COPY:
                    report.add("COPIE SUSPECTE", f"contenu anormal, lecture arrêtée : {name}")
                    return
    except (OSError, EOFError, zlib.error):
        raise ValueError from None
    finally:
        process.stdout.close()
        process.kill()
        process.wait()
    if bad:
        report.add("COPIE SUSPECTE", f"{bad} ligne(s) illisible(s) : {name}")


def list_copies(tools, ignored, report):
    """Copies à lire : nom et date de dépôt. Tout autre fichier est signalé."""
    entries = tools.listing(f"{common.AUDIT_BUCKET}/log", *common.ALL_VERSIONS)
    entries.sort(key=lambda entry: entry["ModTime"])
    deposits = {}
    total = 0
    for entry in entries:
        name, size = entry["Path"], entry["Size"]
        # Nom de l'attaquant : échappé et coupé. --ignore accepte cette forme.
        shown = ascii(name)[1:-1][:200]
        if name in ignored or shown in ignored:
            print(f"Ignorée à la demande : {shown}")
        elif not AUDIT_NAME.fullmatch(name):
            report.add("COPIE SUSPECTE", f"nom inattendu, non lue : {shown}")
        elif name in deposits:
            report.add("COPIE SUSPECTE", f"nom en double, une seule lue : {name}")
        elif size > MAX_STORED or total + size > MAX_DOWNLOAD:
            report.add("COPIE SUSPECTE", f"taille anormale ({size} octets), non lue : {name}")
        else:
            total += size
            deposits[name] = datetime.fromisoformat(entry["ModTime"])
    return deposits


def download(tools, deposits, report):
    """Télécharge ces copies-là, et rien d'autre du dossier."""
    names = SECRETS_DIR / "names"
    common.write_private(names, "".join(f"{name}\n" for name in deposits))
    try:
        tools.rclone(
            *("copy", "--transfers", "16", "--files-from-raw", str(names), *common.ALL_VERSIONS),
            *(f"s3:{common.AUDIT_BUCKET}/log", str(WORK_DIR / "log")),
        )
    except BackupError:
        # Celles qui manquent seront dites illisibles ; les autres se comparent.
        report.add("COPIE SUSPECTE", "au moins une copie n'a pas pu être téléchargée")


def check_deposits(deposits, now, since, report):
    """Copies remplacées ou fabriquées, et périodes sans copie."""
    for name, uploaded in deposits.items():
        match = AUDIT_NAME.fullmatch(name)
        named = common.named_date(match[1])
        if any(match.groups()[1:]) and now - uploaded < LOCK:
            report.add("COPIE SUSPECTE", f"ancienne version présente, fichier remplacé ou masqué : {name}")
        elif named is None or abs(uploaded - named) > MAX_DELAY:
            report.add("COPIE SUSPECTE", f"déposée le {uploaded:%Y-%m-%d %H:%M} UTC : {name}")
    dates = [*sorted(deposits.values()), now]
    for before, after in zip(dates, dates[1:]):
        # Au-delà du verrou, les copies expirent, pas forcément dans l'ordre.
        if after - before > MAX_GAP and after > since and now - after < LOCK:
            report.add("AUCUNE COPIE", f"du {before:%Y-%m-%d %H:%M} au {after:%Y-%m-%d %H:%M} UTC")


def read_copies(deposits, identity, current, now, report):
    """Lit toutes les copies et les compare à la base. Renvoie id → dernier dépôt."""
    seen = {}
    deleted = {}
    differing = {}
    contradictory = set()
    introduced = Counter()
    unreadable = []
    # Par date de dépôt : la première copie d'un événement fait foi, une copie
    # fabriquée plus tard ne peut pas la remplacer.
    for name in sorted(deposits, key=deposits.get):
        try:
            for event in read_copy(WORK_DIR / "log" / name, identity, name, report):
                identifier = event["id"]
                row = current.get(identifier)
                if row is None:
                    if identifier in deleted:
                        first = deleted[identifier]
                    elif len(deleted) < MAX_DELETED:
                        first = deleted[identifier] = event
                        introduced[name] += 1
                    else:
                        continue
                elif identifier in differing:
                    first = differing[identifier]
                else:
                    # Colonnes de la copie seulement : une migration peut en ajouter.
                    same = all(row.get(key) == value for key, value in event.items())
                    if not same and identifier in seen:
                        contradictory.add(identifier)
                    elif not same:
                        differing[identifier] = event
                    first = event
                if any(first.get(key, value) != value for key, value in event.items()):
                    contradictory.add(identifier)
                if row is not None:
                    seen[identifier] = deposits[name]
        except Exception:  # pylint: disable=broad-except
            # Quoi que contienne cette copie, les autres doivent être lues.
            unreadable.append(name)
    if len(unreadable) == len(deposits):
        raise BackupError("aucune copie ne s'ouvre : mauvaise clé privée, ou réseau ?")
    for name in unreadable:
        report.add("COPIE SUSPECTE", f"illisible : {name}")
    for identifier in sorted(contradictory):
        report.add("COPIES CONTRADICTOIRES", identifier)
    for event in differing.values():
        report.add("MODIFIÉ EN BASE", event)
    for event in deleted.values():
        if now - created_at(event) < RETENTION:
            report.add("EFFACÉ DE LA BASE", event)
    if len(deleted) >= MAX_DELETED:
        report.add("COPIE SUSPECTE", f"plus de {MAX_DELETED} événements absents, liste tronquée")
    # De quoi repérer une copie qui noierait la liste sous de faux événements.
    for name, count in introduced.most_common(5):
        if count > 100:
            print(f"{count} événements absents de la base viennent d'abord de {name}")
    return seen


def check_coverage(seen, current, last, since, report):
    """Événements de la base jamais copiés, ou sortis des copies complètes."""
    stale = silenced = 0
    for identifier, event in current.items():
        date = created_at(event)
        # Trop récent, ou trop ancien pour être encore copié.
        if not last - AUDIT_COPIED + MAX_AGE < date < last - AUDIT_OVERLAP:
            continue
        if identifier not in seen:
            if date > since:
                report.add("ABSENT DES COPIES", event)
            else:
                silenced += 1
        elif last - seen[identifier] > MAX_AGE:
            stale += 1
    if silenced:
        print(f"--since tait {silenced} événement(s) absent(s) des copies")
    if stale:
        report.add("AUCUNE COPIE", f"complète récente : {stale} événement(s) bientôt sans protection")


def read_database(tools, report):
    """Journal actuel de la base, par identifiant.

    Si la base refuse ou déborde, les copies sont lues quand même : leurs
    événements ressortent alors comme effacés, avec leur contenu.
    """
    process = subprocess.Popen(
        tools.query_command(AUDIT_ROWS),
        env=tools.environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    current = {}
    bad = 0
    while line := process.stdout.readline(MAX_LINE):
        event = parse(line)
        if event is None:
            bad += 1
        else:
            current[event["id"]] = event
        if len(current) > MAX_ROWS or bad > MAX_ROWS:
            process.kill()
            break
    process.stdout.close()
    if process.wait() != 0:
        report.add("BASE ILLISIBLE", "lecture du journal impossible ou interrompue")
    if bad:
        report.add("BASE ILLISIBLE", f"{bad} ligne(s) du journal n'ont pas la forme attendue")
    return current


def main():
    """Télécharge et ouvre toutes les copies, puis les compare à la base."""
    parser = argparse.ArgumentParser(description="Compare le journal de sécurité à ses copies.")
    parser.add_argument(
        "--since",
        default="2000-01-01",
        type=lambda text: datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc),
        help="AAAA-MM-JJ : tait les périodes sans copie, et les événements jamais copiés, d'avant",
    )
    parser.add_argument(
        "--ignore", action="append", default=[], metavar="COPIE", help="copie fausse déjà examinée"
    )
    arguments = parser.parse_args()
    since = arguments.since
    check_memory()
    s3 = {
        "region": "fr-par",
        "access_key": setting("LUEUR_RESTORE_S3_ACCESS_KEY", r"\w+"),
        "secret_key": ask("Clé secrète Scaleway (lecture du bucket)"),
    }
    database = {
        "host": setting("LUEUR_AUDIT_DB_HOST", r"[a-z0-9.-]+"),
        "port": "5432",
        "dbname": common.AUDITED_DATABASE,
        "user": setting("LUEUR_AUDIT_DB_USER", r"[a-z0-9_.]+"),
        "password": ask("Mot de passe de ce compte de base"),
        "sslmode": "verify-full",
        "sslrootcert": "/restore/supabase-ca.crt",
    }
    tools = Tools(SECRETS_DIR, database, s3)
    identity = ask("Clé privée des sauvegardes (AGE-SECRET-KEY-…)")
    now = datetime.now(timezone.utc)
    report = Report()

    # Anciennes versions comprises : un fichier remplacé garde son original.
    try:
        deposits = list_copies(tools, arguments.ignore, report)
        if not deposits:
            raise BackupError("aucune copie du journal")
        check_deposits(deposits, now, since, report)
        download(tools, deposits, report)
        current = read_database(tools, report)
        seen = read_copies(deposits, identity, current, now, report)
        check_coverage(seen, current, max(deposits.values()), since, report)
        print(f"{len(deposits)} copies, {len(current)} événements en base.")
    finally:
        # Même si la suite échoue : ce qui est déjà trouvé compte.
        total = report.show()
    if total:
        raise BackupError(f"{total} anomalie(s), voir README")
    print("Journal intact.")


if __name__ == "__main__":
    try:
        main()
    except BackupError as error:
        sys.exit(f"ERREUR : {error}")
    except Exception as error:  # pylint: disable=broad-except
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
