"""Partagé par backup.py et restore.py (ADR 0055).

Règle 5 : aucun nom de fichier d'utilisateur, aucune valeur de connexion ni
réponse d'API dans les messages ; seulement des nombres et des codes.
"""

import json
import os
import re
import subprocess
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

BUCKET = "lueur-beta-backups"
AUDIT_BUCKET = "lueur-beta-audit"
MEDIA_BUCKET = "item-media"
S3_ENDPOINT = "https://s3.{region}.scw.cloud"

# calendrier/item/révision/fichier, comme supabase/scripts/lib/storage-copy.mjs.
# Sert aussi de garde : un nom ne peut pas sortir du dossier de travail.
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
MEDIA_NAME = re.compile(rf"{UUID}/{UUID}/[1-9][0-9]{{0,9}}/(?:photo|thumbnail)")
# Date de la sauvegarde, puis dernière migration de la base.
# Expiration des sauvegardes (tofu/storage.tf).
BACKUP_LIFE = timedelta(days=30)
DUMP_NAME = re.compile(r"([0-9]{8}T[0-9]{6}Z)_([0-9]{14})\.sql\.gz\.age")


# Sauvegardé et restauré : ces schémas, et rien d'autre.
SCHEMAS = ["public", "private", "audit", "auth", "storage"]
# Sauf ces données, inutiles à une restauration ou dangereuses dans une copie
# volée : sessions, jetons, états passagers et journal interne d'Auth.
EXCLUDED_DATA = [
    *(
        f"auth.{table}"
        for table in (
            "audit_log_entries custom_oauth_providers flow_state mfa_amr_claims mfa_challenges "
            "oauth_authorizations oauth_client_states oauth_clients oauth_consents "
            "one_time_tokens refresh_tokens saml_providers saml_relay_states "
            "schema_migrations scim_tokens scim_users sessions sso_domains sso_providers "
            "webauthn_challenges webauthn_credentials"
        ).split()
    ),
    # Liés à une session, valables quelques minutes.
    "private.device_challenges",
    "private.session_reauthentications",
    # Recréés par les migrations ou par Supabase.
    "storage.buckets",
    "storage.buckets_analytics",
    "storage.buckets_vectors",
    "storage.migrations",
    "storage.vector_indexes",
]

# Cible d'une restauration, déduite de la seule référence du projet.
PROJECT = r"[a-z]{20}"
SUPABASE_URL = "https://{project}.supabase.co"
RESTORE_USER = "postgres.{project}"
RESTORE_DATABASE = "postgres"
# Écart maximal, en secondes, entre le nom d'une sauvegarde et son dépôt.
MAX_UPLOAD_DELAY = 3 * 3600


# Copies du journal de sécurité (ADR 0056) : une date, puis une ligne JSON par
# événement. Toutes les colonnes, y compris celles d'une future migration.
# rclone ajoute « -v<date> » au nom d'une ancienne version (ALL_VERSIONS).
_VERSION = r"(-v[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}-[0-9]{3})?"
VERSION = re.compile(_VERSION.removesuffix("?"))
AUDIT_NAME = re.compile(
    rf"([0-9]{{8}}T[0-9]{{6}}Z){_VERSION}\.jsonl{_VERSION}\.gz{_VERSION}\.age"
)
ALL_VERSIONS = ["--s3-versions"]
AUDIT_ROWS = "select to_jsonb(a) from audit.audit_log as a"
AUDIT_OVERLAP = timedelta(hours=1)
# Âge maximal d'un événement copié. Sa dernière copie vit 91 jours de plus : il est
# couvert toute l'année où la base le garde, et pas au-delà (politique de
# confidentialité : 12 mois).
AUDIT_COPIED = timedelta(days=365 - 92)
AUDITED_DATABASE = "postgres"


class BackupError(Exception):
    """Échec attendu, au message sans donnée sensible."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse les redirections : elles emporteraient la clé service_role."""

    def redirect_request(self, *_args, **_kwargs):
        return None


HTTP = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def named_date(text):
    """Date d'un nom de fichier, ou None : « 20261399T000000Z » a la bonne forme."""
    try:
        return datetime.strptime(text, "%Y%m%dT%H%M%S%z")
    except ValueError:
        return None


def write_private(path, content):
    """Écrit un fichier lisible par ce seul utilisateur."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        file.write(content)


def storage_request(url, key, name, data=None):
    """Requête vers un fichier du stockage Supabase (lecture, ou dépôt si `data`)."""
    headers = {"apikey": key, "Authorization": f"Bearer {key}"}
    action = "object/authenticated"
    if data is not None:
        action = "object"
        # La base restaurée décrit déjà le fichier : il la rejoint, même nom.
        headers |= {"Content-Type": "application/octet-stream", "x-upsert": "true"}
    return urllib.request.Request(
        f"{url}/storage/v1/{action}/{MEDIA_BUCKET}/{name}", data=data, headers=headers
    )


class Tools:
    """psql, pg_dump et rclone, configurés par des fichiers en mémoire.

    Jamais de secret dans les arguments ni dans l'environnement : ils seraient
    visibles dans la liste des processus ou la configuration du conteneur.
    """

    def __init__(self, directory, database, s3):
        directory = Path(directory)
        for value in database.values():
            if "\n" in value:
                raise BackupError("paramètre de connexion invalide")
        service = "".join(f"{key}={value}\n" for key, value in database.items())
        write_private(directory / "pg_service.conf", f"[lueur]\n{service}")
        write_private(
            directory / "rclone.conf",
            "[s3]\ntype = s3\nprovider = Scaleway\nacl = private\nno_check_bucket = true\n"
            f"region = {s3['region']}\nendpoint = {S3_ENDPOINT.format(region=s3['region'])}\n"
            f"access_key_id = {s3['access_key']}\nsecret_access_key = {s3['secret_key']}\n",
        )
        self.environment = {
            "PATH": os.environ["PATH"],
            "HOME": str(directory),
            "PGSERVICEFILE": str(directory / "pg_service.conf"),
            "PGSERVICE": "lueur",
            "RCLONE_CONFIG": str(directory / "rclone.conf"),
        }

    def run(self, *command, **options):
        """Lance une commande et renvoie sa sortie, ou lève une erreur sans détail.

        La sortie d'erreur est masquée : psql y cite des lignes de données, rclone
        des noms de fichiers.
        """
        result = subprocess.run(
            command,
            env=self.environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            check=False,
            **options,
        )
        if result.returncode != 0:
            raise BackupError(f"{command[0]} a échoué (code {result.returncode})")
        return result.stdout.decode("utf-8")

    def query(self, sql):
        """Lignes renvoyées par une requête, colonnes séparées par « | »."""
        # Pas splitlines() : il coupe aussi sur des caractères permis dans du JSON.
        output = self.run(*self.query_command(sql))
        return output.removesuffix("\n").split("\n") if output else []

    def query_command(self, sql):
        """Commande psql d'une requête, lue par paquets pour borner la mémoire."""
        # Écriture des dates et des octets fixée ici, quel que soit le compte.
        return [
            *("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-v", "FETCH_COUNT=1000"),
            *("-c", "set timezone = 'UTC'", "-c", "set bytea_output = 'hex'", "-c", sql),
        ]

    def encrypt(self, command, recipient, target):
        """Compresse et chiffre la sortie d'une commande, sans rien écrire en clair."""
        options = {"env": self.environment, "stderr": subprocess.DEVNULL}
        with open(target, "wb") as output:
            first = subprocess.Popen(command, stdout=subprocess.PIPE, **options)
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

    def rclone(self, *arguments):
        """Commande rclone, avec quelques nouveaux essais en cas de panne."""
        return self.run("rclone", "--retries", "5", *arguments)

    def listing(self, path, *options):
        """Tous les fichiers d'un dossier du bucket, sous-dossiers compris."""
        return json.loads(
            self.rclone(
                "lsjson", "-R", "--files-only", "--use-server-modtime", *options, f"s3:{path}"
            )
        )

    def deposits(self, path, pattern):
        """Fichiers d'un dossier du bucket : nom et date de dépôt DU SERVEUR.

        Le nom est choisi par l'instance ; la date de dépôt, non.
        """
        return {
            entry["Name"]: datetime.fromisoformat(entry["ModTime"])
            for entry in sorted(self.listing(path), key=lambda entry: entry["Path"])
            if pattern.fullmatch(entry["Path"])
        }

    def migration(self):
        """Dernière migration appliquée à la base."""
        rows = self.query("select max(version) from supabase_migrations.schema_migrations")
        if len(rows) != 1 or not re.fullmatch(r"[0-9]{14}", rows[0]):
            raise BackupError("version de la base illisible")
        return rows[0]
