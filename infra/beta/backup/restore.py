#!/usr/bin/env python3
"""Restauration d'une sauvegarde dans un projet Supabase VIDE (ADR 0055).

À lancer depuis un poste d'administration (voir README), jamais depuis
l'instance : c'est ici que la clé privée est utilisée. Les secrets sont demandés
au clavier et jamais affichés ; la clé privée n'est jamais écrite.

Une sauvegarde n'est PAS digne de confiance : l'instance ne détient qu'une clé
publique, mais elle suffit pour fabriquer un fichier valide. Son contenu est donc
comparé à une liste fermée avant que psql, qui sait lancer des commandes, le lise.

Étapes : choix de la sauvegarde, confirmation du projet cible, lecture à blanc,
restauration en une transaction, comparaison des nombres de lignes, contrôle des
références, puis copie des fichiers.
"""

import argparse
import getpass
import hashlib
import os
import re
import subprocess
import sys
import urllib.error
from datetime import datetime, timezone
from pathlib import Path

import common
from common import DUMP_NAME, HTTP, MEDIA_NAME, BackupError, Tools, storage_request, write_private

SQL_DIR = Path(__file__).parent / "sql"
# En mémoire : mots de passe, le temps de la restauration.
SECRETS_DIR = Path("/tmp")
# Sur le disque du conteneur : contenus chiffrés seulement.
WORK_DIR = Path("/work")

# Tout ce que pg_dump écrit hors des données, ligne entière. Une ligne inconnue
# (nouvelle version de pg_dump, ou fichier fabriqué) fait refuser la sauvegarde.
ALLOWED_LINES = {
    b"\n",
    b"SET statement_timeout = 0;\n",
    b"SET lock_timeout = 0;\n",
    b"SET idle_in_transaction_session_timeout = 0;\n",
    b"SET transaction_timeout = 0;\n",
    b"SET client_encoding = 'UTF8';\n",
    b"SET standard_conforming_strings = on;\n",
    b"SELECT pg_catalog.set_config('search_path', '', false);\n",
    b"SET check_function_bodies = false;\n",
    b"SET xmloption = content;\n",
    b"SET client_min_messages = warning;\n",
    b"SET row_security = off;\n",
}
ALLOWED_PATTERNS = [
    # Pas de retour chariot : psql y verrait la fin du commentaire.
    re.compile(rb"--[^\r\n]*\n"),
    # Pose par pg_dump pour interdire les métacommandes à psql.
    re.compile(rb"\\(?:un)?restrict [A-Za-z0-9]+\n"),
    re.compile(rb"SELECT pg_catalog\.setval\('\"\w+\"\.\"\w+\"', [0-9]+, (?:true|false)\);\n"),
]
COPY = re.compile(rb'COPY "(\w+)"\."(\w+)" \("\w+"(?:, "\w+")*\) FROM stdin;\n')

# Les sessions ne sont pas sauvegardées : les appareils sont déliés de la leur,
# comme le fait la base quand une session est supprimée.
FORGET_SESSIONS = "update public.devices set session_id = null where session_id is not null"


def ask(label):
    """Demande un secret sans l'afficher."""
    value = getpass.getpass(f"{label} : ").strip()
    if not value:
        raise BackupError("valeur vide")
    return value


def setting(name, pattern):
    """Réglage non secret, donné par l'environnement."""
    value = os.environ.get(name, "")
    if not re.fullmatch(pattern, value):
        raise BackupError(f"{name} manquant ou invalide")
    return value


def check_memory():
    """Refuse d'écrire un mot de passe ailleurs qu'en mémoire."""
    mounts = [line.split()[1:3] for line in Path("/proc/mounts").read_text().splitlines()]
    if [str(SECRETS_DIR), "tmpfs"] not in mounts:
        raise BackupError(f"{SECRETS_DIR} doit être en mémoire (--tmpfs, voir README)")


def decrypt(source, identity):
    """Ouvre une sauvegarde : (déchiffrement, décompression)."""
    first = subprocess.Popen(
        # Clé lue sur l'entrée standard : ni fichier, ni argument.
        ["age", "--decrypt", "--identity", "-", str(source)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    second = subprocess.Popen(
        ["gzip", "-dc"], stdin=first.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    first.stdout.close()
    try:
        first.stdin.write(f"{identity}\n".encode())
        first.stdin.close()
    except BrokenPipeError:
        pass  # age s'est déjà arrêté : son code de sortie est lu par l'appelant.
    return first, second


def table_of(match):
    """Table visée par un COPY, si une sauvegarde de Lueur peut la contenir."""
    schema, name = match[1].decode(), match[2].decode()
    table = f"{schema}.{name}"
    if schema not in common.SCHEMAS or table in common.EXCLUDED_DATA:
        raise BackupError("la sauvegarde vise une table inattendue : NE PAS l'utiliser")
    return table


def inspect(source, identity):
    """Lit toute la sauvegarde sans rien restaurer : lignes par table.

    Obligatoire avant psql, pour deux raisons : age ne signale une altération ou
    une coupure qu'à la fin, et le contenu peut être hostile (voir l'en-tête).
    """
    first, second = decrypt(source, identity)
    counts = {}
    table = None
    suspicious = complete = False
    for line in second.stdout:
        # psql lit autrement que nous une ligne portant un octet nul, et accepte
        # aussi « \. » suivi d'un retour chariot comme fin des données.
        if b"\0" in line or line == b"\\.\r\n":
            suspicious = True
        elif table is not None:
            if line == b"\\.\n":
                table = None
            else:
                counts[table] += 1
        elif match := COPY.fullmatch(line):
            table = table_of(match)
            if table in counts:
                suspicious = True
            counts[table] = 0
        elif line not in ALLOWED_LINES and not any(p.fullmatch(line) for p in ALLOWED_PATTERNS):
            suspicious = True
        elif line.startswith(b"-- PostgreSQL database dump complete"):
            complete = True
        if suspicious:
            first.kill()
            second.kill()
            raise BackupError("contenu inattendu dans la sauvegarde : NE PAS l'utiliser")
    if second.wait() != 0 or first.wait() != 0:
        raise BackupError("sauvegarde illisible : mauvaise clé, ou fichier altéré")
    if not complete or table is not None or not counts:
        raise BackupError("sauvegarde incomplète")
    return counts


def restore_database(tools, source, identity):
    """Restaure tout, ou rien."""
    first, second = decrypt(source, identity)
    # `replica` : ni trigger ni clé étrangère pendant la copie, sinon l'ordre des
    # tables compterait et les règles métier refuseraient des données passées.
    # Contrôlé ensuite par la recherche d'orphelins.
    tools.run(
        "psql",
        "-Xq",
        "--single-transaction",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "set session_replication_role = replica",
        "-f",
        "-",
        "-c",
        FORGET_SESSIONS,
        stdin=second.stdout,
    )
    second.stdout.close()
    if second.wait() != 0 or first.wait() != 0:
        raise BackupError("lecture interrompue pendant la restauration")


def check_database(tools, expected):
    """Compare la base à la sauvegarde, puis cherche les références orphelines."""
    for table, count in expected.items():
        schema, name = table.split(".")
        found = tools.query(f'select count(*) from "{schema}"."{name}"')
        if found != [str(count)]:
            raise BackupError(f"nombre de lignes différent dans {table}")
    rows = tools.query((SQL_DIR / "orphans.sql").read_text(encoding="utf-8"))
    orphans = [row for row in rows if not row.endswith("|0")]
    if orphans:
        raise BackupError(f"{len(orphans)} clé(s) étrangère(s) avec des orphelins")


def restore_media(tools, url, key):
    """Renvoie au stockage les fichiers décrits par la base restaurée.

    Renvoie (fichiers décrits, absents de la sauvegarde, altérés).
    """
    rows = [row.split("|") for row in tools.query((SQL_DIR / "hashes.sql").read_text("utf-8"))]
    if not all(MEDIA_NAME.fullmatch(name) for name, _ in rows):
        raise BackupError("nom de fichier inattendu dans la sauvegarde")
    missing = altered = 0
    # Par lots, pour borner la place prise. Seulement les noms de la base : une
    # copie plus récente ou supprimée depuis n'a rien à faire dans le site.
    for start in range(0, len(rows), 50):
        batch = rows[start : start + 50]
        names = WORK_DIR / "names"
        write_private(names, "".join(f"{name}\n" for name, _ in batch))
        tools.rclone(
            "copy",
            "--files-from-raw",
            str(names),
            f"s3:{common.BUCKET}/media",
            str(WORK_DIR / "media"),
        )
        for name, expected in batch:
            path = WORK_DIR / "media" / name
            if not path.is_file():
                missing += 1
                continue
            content = path.read_bytes()
            path.unlink()
            # Empreinte signée par l'expéditeur : l'app refuserait ce fichier.
            if expected and hashlib.blake2b(content, digest_size=32).hexdigest() != expected:
                altered += 1
                continue
            try:
                with HTTP.open(storage_request(url, key, name, content), timeout=120):
                    pass
            except urllib.error.HTTPError as error:
                raise BackupError(f"dépôt refusé (HTTP {error.code})") from None
        print(f"Fichiers : {min(start + 50, len(rows))} / {len(rows)}", flush=True)
    return len(rows), missing, altered


def available_dumps(tools):
    """Sauvegardes de la base, de la plus ancienne à la plus récente."""
    return tools.deposits(f"{common.BUCKET}/db", DUMP_NAME)


def replaced(dump, uploaded):
    """Un dépôt suit son nom de quelques minutes. Sinon : fichier fabriqué ou remplacé."""
    named = common.named_date(DUMP_NAME.fullmatch(dump)[1])
    return named is None or abs((uploaded - named).total_seconds()) > common.MAX_UPLOAD_DELAY


def suspicious_files(tools, dumps, now):
    """Compte les anciennes versions et fichiers étrangers, hors expiration normale."""
    count = 0
    for entry in tools.listing(f"{common.BUCKET}/db", *common.ALL_VERSIONS):
        name = entry["Path"]
        original = common.VERSION.sub("", name)
        match = DUMP_NAME.fullmatch(original)
        named = common.named_date(match[1]) if match else None
        # Effacée par le bucket à son terme, une sauvegarde reste 7 jours comme
        # ancienne version, sans version courante.
        expired = named and now - named >= common.BACKUP_LIFE and original not in dumps
        if name not in dumps and not expired:
            count += 1
    return count


def choose_dump(dumps, wanted, ignore_date=False):
    """Sauvegarde demandée, ou la dernière ; refuse un nom et un dépôt discordants."""
    dump = wanted or (list(dumps)[-1] if dumps else "")
    if dump not in dumps:
        raise BackupError("sauvegarde introuvable")
    if replaced(dump, dumps[dump]) and not ignore_date:
        raise BackupError("nom et date de dépôt discordants : NE PAS utiliser cette sauvegarde")
    print(f"Sauvegarde : {dump}, déposée le {dumps[dump]:%Y-%m-%d à %H:%M %Z}.", flush=True)
    return dump


def fetch_and_inspect(tools, dump, identity):
    """Télécharge la sauvegarde et la lit à blanc."""
    tools.rclone("copy", f"s3:{common.BUCKET}/db/{dump}", str(WORK_DIR))
    counts = inspect(WORK_DIR / dump, identity)
    print(f"Lecture à blanc : {sum(counts.values())} lignes, {len(counts)} tables.", flush=True)
    return counts


def check_target(tools, dump):
    """La base cible doit être vide et avoir le schéma de la sauvegarde."""
    if tools.query("select count(*) from auth.users") != ["0"]:
        raise BackupError("la base cible contient déjà des comptes")
    migration = DUMP_NAME.fullmatch(dump)[2]
    if tools.migration() != migration:
        raise BackupError(f"la base cible doit être à la migration {migration}")


def restore(arguments, s3):
    """Restaure la base, puis les fichiers, dans UN projet désigné une seule fois."""
    # Base et stockage tirés de la même référence : impossible de viser deux
    # projets différents, dont l'un serait la production.
    project = setting("LUEUR_RESTORE_PROJECT", common.PROJECT)
    url = common.SUPABASE_URL.format(project=project)
    database = {
        "host": setting("LUEUR_RESTORE_DB_HOST", r"[a-z0-9.-]+"),
        "port": "5432",
        "dbname": common.RESTORE_DATABASE,
        "user": common.RESTORE_USER.format(project=project),
        "password": ask("Mot de passe de la base CIBLE"),
        "sslmode": "verify-full",
        "sslrootcert": "/restore/supabase-ca.crt",
    }
    tools = Tools(SECRETS_DIR, database, s3)
    if not arguments.media_only:
        dump = choose_dump(available_dumps(tools), arguments.dump, arguments.ignore_date)
        check_target(tools, dump)
    print(f"Tout sera écrit dans le projet {project}. Les fichiers de même nom y seront REMPLACÉS.")
    if input("Retaper la référence du projet pour confirmer : ").strip() != project:
        raise BackupError("confirmation différente, rien n'a été écrit")
    key = ask("Clé service_role du projet CIBLE")

    if not arguments.media_only:
        identity = ask("Clé privée des sauvegardes (AGE-SECRET-KEY-…)")
        counts = fetch_and_inspect(tools, dump, identity)
        restore_database(tools, WORK_DIR / dump, identity)
        check_database(tools, counts)
        print("Base restaurée : mêmes nombres de lignes, aucune référence orpheline.", flush=True)

    total, missing, altered = restore_media(tools, url, key)
    incomplete = tools.query((SQL_DIR / "media.sql").read_text(encoding="utf-8"))
    if missing or altered or incomplete != ["0"]:
        raise BackupError(
            f"fichiers : {missing} absent(s) de la sauvegarde, {altered} altéré(s) ; "
            f"{incomplete[0]} photo(s) incomplète(s) en base"
        )
    print(f"Restauration terminée : {total} fichiers, empreintes vérifiées.")


def main():
    """Lit les options, puis liste, vérifie ou restaure."""
    parser = argparse.ArgumentParser(description="Restaure une sauvegarde de Lueur.")
    parser.add_argument("dump", nargs="?", help="nom de la sauvegarde (défaut : la dernière)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--list", action="store_true", help="liste les sauvegardes")
    mode.add_argument("--check", action="store_true", help="lit une sauvegarde sans restaurer")
    mode.add_argument(
        "--media-only", action="store_true", help="reprend les fichiers, base déjà restaurée"
    )
    parser.add_argument(
        "--ignore-date",
        action="store_true",
        help="accepte une sauvegarde remise en place à la main après un piratage",
    )
    arguments = parser.parse_args()
    if arguments.ignore_date and not arguments.dump:
        parser.error("--ignore-date exige le nom de la sauvegarde")
    check_memory()
    s3 = {
        "region": "fr-par",
        "access_key": setting("LUEUR_RESTORE_S3_ACCESS_KEY", r"\w+"),
        "secret_key": ask("Clé secrète Scaleway (lecture du bucket)"),
    }
    if arguments.list:
        for name, date in available_dumps(Tools(SECRETS_DIR, {}, s3)).items():
            print(f"{name}  déposée le {date:%Y-%m-%d à %H:%M %Z}")
    elif arguments.check:
        tools = Tools(SECRETS_DIR, {}, s3)
        dumps = available_dumps(tools)
        # Cherché ici et non par l'instance, qui ne se dénoncerait pas elle-même.
        strangers = suspicious_files(tools, dumps, datetime.now(timezone.utc))
        # Toutes, et pas seulement la dernière : un attaquant discret remplacerait
        # les anciennes, dont l'original n'est gardé que 7 jours.
        suspects = [name for name, date in dumps.items() if replaced(name, date)]
        if suspects:
            raise BackupError(
                f"{len(suspects)} sauvegarde(s) déposée(s) à une date qui ne correspond pas à leur "
                "nom : piratage possible, voir README. NE PAS les utiliser"
            )
        dump = choose_dump(dumps, arguments.dump)
        fetch_and_inspect(tools, dump, ask("Clé privée des sauvegardes (AGE-SECRET-KEY-…)"))
        print("Sauvegarde lisible et complète.")
        # Dit à la fin : un envoi répété ne doit pas empêcher de vérifier la dernière.
        if strangers:
            raise BackupError(
                f"{strangers} fichier(s) remplacé(s) ou étranger(s) parmi les sauvegardes : piratage "
                "possible, ou simple envoi répété après une erreur réseau, voir README"
            )
    else:
        restore(arguments, s3)


if __name__ == "__main__":
    try:
        main()
    except BackupError as error:
        sys.exit(f"ERREUR : {error}")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
