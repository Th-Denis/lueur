"""Partagé par backup.py et restore.py (ADR 0055).

Règle 5 : aucun nom de fichier d'utilisateur, aucune valeur de connexion ni
réponse d'API dans les messages ; seulement des nombres et des codes.
"""

import os
import re
import subprocess
import urllib.request
from pathlib import Path

BUCKET = "lueur-beta-backups"
MEDIA_BUCKET = "item-media"
S3_ENDPOINT = "https://s3.{region}.scw.cloud"

# calendrier/item/révision/fichier, comme supabase/scripts/lib/storage-copy.mjs.
# Sert aussi de garde : un nom ne peut pas sortir du dossier de travail.
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
MEDIA_NAME = re.compile(rf"{UUID}/{UUID}/[1-9][0-9]{{0,9}}/(?:photo|thumbnail)")
# Date de la sauvegarde, puis dernière migration de la base.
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


class BackupError(Exception):
    """Échec attendu, au message sans donnée sensible."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse les redirections : elles emporteraient la clé service_role."""

    def redirect_request(self, *_args, **_kwargs):
        return None


HTTP = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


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
        output = self.run("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-c", sql)
        return output.splitlines()

    def rclone(self, *arguments):
        """Commande rclone, avec quelques nouveaux essais en cas de panne."""
        return self.run("rclone", "--retries", "5", *arguments)

    def migration(self):
        """Dernière migration appliquée à la base."""
        rows = self.query("select max(version) from supabase_migrations.schema_migrations")
        if len(rows) != 1 or not re.fullmatch(r"[0-9]{14}", rows[0]):
            raise BackupError("version de la base illisible")
        return rows[0]
