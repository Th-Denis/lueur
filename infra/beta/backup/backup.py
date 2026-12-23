#!/usr/bin/env python3
"""Sauvegarde de la bêta : base et fichiers, vers le bucket Scaleway (ADR 0055).

Lancé chaque nuit par l'unité `lueur-backup`, dans un conteneur en lecture seule.

- Base : données exportées, compressées et chiffrées par age AU FIL DE L'EAU ;
  le clair n'est jamais écrit. Seule une clé publique est ici : l'instance ne
  peut pas relire ses propres sauvegardes.
- Fichiers : enveloppes déjà chiffrées par les appareils, copiées telles quelles.
  Seuls ceux qui manquent, ou dont la copie vieillit, sont envoyés.
- Rien n'est jamais effacé du bucket : la clé n'en a pas le droit. Les copies
  expirent d'elles-mêmes après 30 jours (tofu/storage.tf).
"""

import json
import subprocess
import sys
import time
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path

import common
from common import HTTP, MEDIA_NAME, BackupError, Tools, storage_request

CONFIG_FILE = Path("/run/lueur/backup.json")
# En mémoire : mots de passe, le temps de la sauvegarde.
SECRETS_DIR = Path("/tmp")
# Sur le disque : contenus déjà chiffrés seulement.
WORK_DIR = Path("/work")
# Une copie expire à 30 jours. Renvoyée dès 15, elle survit à deux semaines de
# pannes ; celle d'un fichier supprimé du site, jamais renvoyée, disparaît.
REFRESH_AFTER = timedelta(days=15)
# Fichiers envoyés par lots, pour borner la place prise sur le disque.
BATCH_BYTES = 500 * 1024 * 1024
# Au-delà, le stockage est en panne : inutile d'essayer les autres fichiers.
MAX_UNREADABLE = 50

# Schémas internes de Supabase, sans donnée de Lueur ou recréés par lui.
IGNORED_SCHEMAS = (
    "_analytics _realtime _supavisor cron extensions graphql graphql_public net pgbouncer "
    "pgsodium pgsodium_masks realtime supabase_functions supabase_migrations vault"
).split()


def dump_database(tools, recipient, target):
    """Exporte la base dans un fichier chiffré."""
    dump = ["pg_dump", "--data-only", "--quote-all-identifiers", "--no-password"]
    dump += [f"--schema={name}" for name in common.SCHEMAS]
    dump += [f"--exclude-table={name}" for name in common.EXCLUDED_DATA]
    options = {"env": tools.environment, "stderr": subprocess.DEVNULL}
    with open(target, "wb") as output:
        first = subprocess.Popen(dump, stdout=subprocess.PIPE, **options)
        second = subprocess.Popen(
            ["gzip", "-6"], stdin=first.stdout, stdout=subprocess.PIPE, **options
        )
        third = subprocess.Popen(
            ["age", "--encrypt", "--recipient", recipient],
            stdin=second.stdout,
            stdout=output,
            **options,
        )
        # Sans cela, un maillon mort ne serait pas vu par le précédent.
        first.stdout.close()
        second.stdout.close()
        codes = [process.wait() for process in (third, second, first)]
    # Les TROIS codes : un export interrompu donnerait un fichier chiffré valide
    # mais incomplet.
    if codes != [0, 0, 0]:
        raise BackupError("export de la base interrompu")


def saved_media(tools):
    """Copies présentes dans le bucket : nom, taille et date d'envoi."""
    listing = tools.rclone(
        "lsjson", "--recursive", "--files-only", "--use-server-modtime", f"s3:{common.BUCKET}/media"
    )
    return {
        entry["Path"]: (entry["Size"], datetime.fromisoformat(entry["ModTime"]))
        for entry in json.loads(listing)
    }


def media_to_send(tools, now):
    """Fichiers du site sans copie récente et de même taille."""
    rows = tools.query(
        "select name || '|' || (metadata->>'size') from storage.objects "
        f"where bucket_id = '{common.MEDIA_BUCKET}' and metadata->>'size' is not null order by name"
    )
    saved = saved_media(tools)
    result = []
    for row in rows:
        name, _, size = row.rpartition("|")
        if not MEDIA_NAME.fullmatch(name):
            raise BackupError("nom de fichier inattendu dans le stockage")
        copy = saved.get(name)
        if copy is None or copy[0] != int(size) or now - copy[1] > REFRESH_AFTER:
            result.append((name, int(size)))
    return result, len(rows)


def download(configuration, name, size):
    """Télécharge un fichier dans le dossier de travail.

    Renvoie False s'il est absent, illisible ou incomplet ; still_listed() tranche.
    Un fichier abîmé ne doit pas empêcher de sauvegarder les suivants.
    """
    request = storage_request(configuration["supabase_url"], configuration["storage_key"], name)
    for attempt in range(4):
        try:
            with HTTP.open(request, timeout=60) as response:
                content = response.read()
            break
        except urllib.error.HTTPError as error:
            # Supabase Storage répond 400 pour un fichier absent.
            if error.code in (400, 404) or attempt == 3:
                return False
        except OSError:
            if attempt == 3:
                raise BackupError("stockage injoignable") from None
        time.sleep(2**attempt)
    if len(content) != size:
        return False
    path = WORK_DIR / "media" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return True


def still_listed(tools, name):
    """Le site décrit-il encore ce fichier ?

    Non : il a été supprimé ou remplacé pendant la sauvegarde, rien d'anormal.
    Oui : le fichier manque, ou l'accès est refusé (Supabase répond 400 aux deux).
    """
    # `name` a passé MEDIA_NAME : ni apostrophe, ni barre oblique inverse.
    rows = tools.query(
        "select count(*) from storage.objects "
        f"where bucket_id = '{common.MEDIA_BUCKET}' and name = '{name}'"
    )
    return rows != ["0"]


def coverage_problems(tools):
    """Ce que la sauvegarde ne couvrirait pas, sans que rien d'autre le signale."""
    problems = []
    known = ", ".join(f"'{name}'" for name in [*common.SCHEMAS, *IGNORED_SCHEMAS])
    schemas = tools.query(
        "select distinct n.nspname from pg_class c join pg_namespace n on n.oid = c.relnamespace "
        "where c.relkind in ('r', 'p') and n.nspname not like 'pg\\_%' "
        f"and n.nspname not in ('information_schema', {known})"
    )
    if schemas:
        problems.append(f"{len(schemas)} schéma(s) inconnu(s), non sauvegardé(s)")
    unsized = tools.query(
        "select count(*) from storage.objects "
        f"where bucket_id = '{common.MEDIA_BUCKET}' and metadata->>'size' is null"
    )
    if unsized != ["0"]:
        problems.append(f"{unsized[0]} fichier(s) sans taille, non sauvegardé(s)")
    return problems


def send_media(tools):
    """Envoie le lot en attente, puis le retire du disque."""
    # move : chaque fichier n'est retiré qu'une fois son envoi vérifié.
    tools.rclone(
        "move",
        "--ignore-times",
        "--delete-empty-src-dirs",
        str(WORK_DIR / "media"),
        f"s3:{common.BUCKET}/media",
    )


def empty_work_dir():
    """Vide le dossier de travail, restes d'une sauvegarde interrompue compris."""
    for path in sorted(WORK_DIR.rglob("*"), reverse=True):
        if path.name == "last-success" and path.parent == WORK_DIR:
            continue
        if path.is_dir():
            path.rmdir()
        else:
            path.unlink()


def main():
    """Base d'abord, puis fichiers : tout ce que la base décrit existe alors déjà."""
    configuration = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    tools = Tools(SECRETS_DIR, configuration["database"], configuration["s3"])
    empty_work_dir()
    now = datetime.now(timezone.utc)

    dump = WORK_DIR / f"{now:%Y%m%dT%H%M%SZ}_{tools.migration()}.sql.gz.age"
    dump_database(tools, configuration["recipient"], dump)
    size = dump.stat().st_size
    tools.rclone("move", str(dump), f"s3:{common.BUCKET}/db")
    print(f"Base sauvegardée ({size} octets chiffrés).", flush=True)

    pending, total = media_to_send(tools, now)
    sent = vanished = unreadable = waiting = 0
    for name, media_size in pending:
        if download(configuration, name, media_size):
            sent += 1
            waiting += media_size
        elif still_listed(tools, name):
            unreadable += 1
            if unreadable > MAX_UNREADABLE:
                break
        else:
            vanished += 1
        if waiting >= BATCH_BYTES:
            send_media(tools)
            waiting = 0
    if waiting:
        send_media(tools)
    print(f"Fichiers : {total} sur le site, {sent} envoyés, {vanished} disparus entre-temps.")
    empty_work_dir()
    # À la fin : le reste est déjà à l'abri. Mais ce n'est pas un succès.
    problems = coverage_problems(tools)
    if unreadable:
        problems.append(f"{unreadable} fichier(s) illisible(s)")
    if problems:
        raise BackupError("sauvegarde INCOMPLÈTE : " + " ; ".join(problems))
    (WORK_DIR / "last-success").write_text(f"{now:%Y-%m-%dT%H:%M:%SZ}\n", encoding="utf-8")


if __name__ == "__main__":
    try:
        main()
    except BackupError as error:
        sys.exit(f"ERREUR : {error}")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
