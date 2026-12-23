#!/usr/bin/env python3
"""Écrit la configuration du site de la bêta en mémoire (ADR 0054, D3).

Lancé par l'unité `lueur-secrets` avant Docker, à chaque démarrage et à chaque
déploiement. Lit les secrets dans Scaleway Secret Manager, les réglages non
secrets de la version active (copie de /opt/lueur/settings.conf), et produit dans /run/lueur :

- runtime.conf    : configuration lue par Node (uid 1000, mode 400) ;
- internal-header : en-tête des routes internes, lu par curl (root, mode 400) ;
- site.conf       : nom public, pour Caddy (aucun secret) ;
- backup.json     : configuration des sauvegardes (ADR 0055), si elles sont réglées ;
- cockpit.json    : envoi des journaux et de l'état (ADR 0057), s'il est réglé.

/run est en mémoire : rien de secret n'est écrit sur le disque, sauf la clé de
lecture elle-même (root, mode 600).

Règle 5 : ni valeur, ni réponse de l'API, ni trace d'exception dans les
journaux ; seulement des noms de variables et des codes HTTP.

Bibliothèque standard seulement : aucune dépendance à installer ni à suivre.
API relevée dans le SDK officiel (scaleway-sdk-go, secret/v1beta1,
AccessSecretVersionByPath), le 2026-12-23.
"""

import base64
import http.client
import json
import os
import re
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

API = "https://api.scaleway.com"
KEY_FILE = Path("/etc/lueur/secret-manager-token")
SETTINGS_FILE = Path("/opt/lueur/current/settings.conf")
# Autorité (publique) qui authentifie la base Supabase pour les sauvegardes.
DATABASE_CA = Path("/opt/lueur/supabase-ca.crt")
OUTPUT_DIR = Path("/run/lueur")
# Utilisateur `node` de l'image du site, `postgres` de celle des sauvegardes.
SITE_UID = 1000
BACKUP_UID = 70
# Attente entre deux essais, en secondes, quand l'API ne répond pas.
RETRY_DELAYS = (2, 5, 10, 30)

UUID = r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}"

# Formes attendues, alignées sur apps/web/src/server/config/environment.ts. Une
# erreur de saisie arrête le déploiement au lieu de casser le site. Aucune ne
# permet l'apostrophe ni le saut de ligne : voir `render`.
SECRETS = {
    "SUPABASE_ANON_KEY": r"[A-Za-z0-9._-]{20,}",
    "SUPABASE_SERVICE_ROLE_KEY": r"[A-Za-z0-9._-]{20,}",
    "LUEUR_SERVER_SECRET": r"[A-Za-z0-9+/]{43}=",
    "LUEUR_NOTIFICATION_DISPATCH_SECRET": r"[A-Za-z0-9_-]{43,512}",
    "LUEUR_REVEAL_CALLER_SECRET": r"(?!lueur-local-dev-)[A-Za-z0-9_-]{32,1024}",
    "LUEUR_SMTP_PASSWORD": r"[!-&(-~]{8,}",
}
# Demandée seulement si la clé publique figure dans les réglages.
VAPID_SECRET = {"LUEUR_VAPID_PRIVATE_KEY": r"[A-Za-z0-9_-]{43}"}
# Demandée seulement si les sauvegardes sont réglées (ADR 0055).
BACKUP_SECRETS = {
    "LUEUR_BACKUP_DB_PASSWORD": r"[A-Za-z0-9_-]{32,}",
    # Distincte de la clé qui lit les secrets : elle n'ouvre que le bucket.
    "LUEUR_BACKUP_S3_SECRET_KEY": r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}",
}
# Demandé seulement si Cockpit est réglé (ADR 0057). Jeton d'ENVOI seul : il ne
# peut ni lire ni effacer les journaux déjà partis.
COCKPIT_SECRET = {"LUEUR_COCKPIT_TOKEN": r"[A-Za-z0-9_-]{20,}"}

# Réglages non secrets admis. Liste fermée : un secret rangé là par erreur, ou
# un réglage de test (LUEUR_PUSH_TEST_ORIGIN), est refusé.
REQUIRED_SETTINGS = {
    "SCW_REGION": r"[a-z]{2}-[a-z]{3}",
    "SCW_PROJECT_ID": UUID,
    "SUPABASE_URL": r"https://[a-z0-9.-]+",
    "LUEUR_SITE_URL": r"https://[a-z0-9.-]+",
    "LUEUR_SMTP_HOST": r"[a-z0-9.-]+",
    "LUEUR_SMTP_PORT": r"[0-9]{2,5}",
    "LUEUR_SMTP_TLS": r"implicit|starttls",
    "LUEUR_SMTP_USER": r"[A-Za-z0-9._@-]+",
    "LUEUR_MAIL_FROM": r"[^\s@'\"]+@[^\s@'\"]+",
}
OPTIONAL_SETTINGS = {
    "LUEUR_OPS_ALERT_EMAIL": r"[^\s@'\"]+@[^\s@'\"]+",
    "LUEUR_VAPID_PUBLIC_KEY": r"[A-Za-z0-9_-]{87}",
    "LUEUR_VAPID_SUBJECT": r"mailto:[^\s@'\"]+@[^\s@'\"]+",
}
# Sauvegardes (ADR 0055) : tous ensemble, ou aucun. Jamais transmis au site.
BACKUP_SETTINGS = {
    "LUEUR_BACKUP_S3_ACCESS_KEY": r"SCW[A-Z0-9]{17}",
    "LUEUR_BACKUP_RECIPIENT": r"age1[0-9a-z]{58}",
    "LUEUR_BACKUP_DB_HOST": r"[a-z0-9.-]+",
    "LUEUR_BACKUP_DB_USER": r"lueur_backup(\.[a-z0-9]+)?",
}
# Surveillance (ADR 0057) : les deux ensemble, ou aucun. Jamais transmis au site.
COCKPIT_SETTINGS = {
    "LUEUR_COCKPIT_LOGS_URL": rf"https://{UUID}\.logs\.cockpit\.[a-z]{{2}}-[a-z]{{3}}\.scw\.cloud",
    # Première échéance parmi les clés de l'instance : rappel 14 jours avant.
    "LUEUR_KEYS_EXPIRE_ON": r"20[0-9]{2}-[0-9]{2}-[0-9]{2}",
}
# Imposés par la chaîne de proxys (ADR 0054, D2), donc pas réglables : Caddy
# remplace X-Forwarded-For, un seul saut de confiance.
FIXED = {
    "NODE_ENV": "production",
    "LUEUR_TRUST_PROXY": "true",
    "LUEUR_TRUSTED_PROXY_HOPS": "1",
}


class ConfigurationError(Exception):
    """Erreur définitive : réessayer n'y changerait rien. Message sans valeur."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse les redirections : urllib renverrait la clé au nouvel hôte."""

    def redirect_request(self, *_args, **_kwargs):
        return None


# ProxyHandler vide : une variable d'environnement ne peut pas détourner l'appel.
_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def read_settings(path):
    """Lit et vérifie les réglages (lignes NOM=valeur, # pour un commentaire)."""
    settings = {}
    known = REQUIRED_SETTINGS | OPTIONAL_SETTINGS | BACKUP_SETTINGS | COCKPIT_SETTINGS
    for number, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        name, separator, value = line.partition("=")
        # Le numéro et non le contenu : la ligne peut porter un secret égaré.
        if not separator or name not in known:
            raise ConfigurationError(f"réglage inconnu à la ligne {number} de {path.name}")
        if name in settings:
            raise ConfigurationError(f"{name} donné deux fois")
        if not re.fullmatch(known[name], value):
            raise ConfigurationError(f"{name} : valeur absente ou de forme inattendue")
        settings[name] = value
    missing = sorted(REQUIRED_SETTINGS.keys() - settings.keys())
    if missing:
        raise ConfigurationError("réglages manquants : " + ", ".join(missing))
    if ("LUEUR_VAPID_PUBLIC_KEY" in settings) != ("LUEUR_VAPID_SUBJECT" in settings):
        raise ConfigurationError("LUEUR_VAPID_PUBLIC_KEY et LUEUR_VAPID_SUBJECT vont ensemble")
    if 0 < len(BACKUP_SETTINGS.keys() & settings.keys()) < len(BACKUP_SETTINGS):
        raise ConfigurationError("réglages des sauvegardes incomplets : " + ", ".join(BACKUP_SETTINGS))
    if 0 < len(COCKPIT_SETTINGS.keys() & settings.keys()) < len(COCKPIT_SETTINGS):
        raise ConfigurationError("réglages de Cockpit incomplets : " + ", ".join(COCKPIT_SETTINGS))
    if "LUEUR_KEYS_EXPIRE_ON" in settings:
        try:
            date.fromisoformat(settings["LUEUR_KEYS_EXPIRE_ON"])
        except ValueError:
            raise ConfigurationError("LUEUR_KEYS_EXPIRE_ON : date impossible") from None
    return settings


def read_token(path):
    """Lit la clé de lecture, en refusant un fichier ouvert à d'autres que root."""
    try:
        info = path.stat()
    except FileNotFoundError:
        raise ConfigurationError(f"{path} absent : y déposer la clé de lecture") from None
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) & 0o077:
        raise ConfigurationError(f"{path} doit appartenir à root, en mode 600")
    token = path.read_text(encoding="utf-8").strip()
    if not re.fullmatch(UUID, token):
        raise ConfigurationError(f"{path} : une clé secrète Scaleway (UUID) est attendue")
    return token


def fetch_secret(name, settings, token):
    """Renvoie la dernière version active d'un secret, en réessayant les pannes."""
    query = urllib.parse.urlencode(
        {
            "secret_path": "/site",
            "secret_name": name,
            "project_id": settings["SCW_PROJECT_ID"],
        }
    )
    url = (
        f"{API}/secret-manager/v1beta1/regions/{settings['SCW_REGION']}"
        f"/secrets-by-path/versions/latest_enabled/access?{query}"
    )
    request = urllib.request.Request(url, headers={"X-Auth-Token": token})
    attempt = 0
    while True:
        try:
            with _OPENER.open(request, timeout=10) as response:
                payload = base64.b64decode(json.loads(response.read())["data"], validate=True)
            break
        except urllib.error.HTTPError as error:
            # 4xx : clé, droits ou secret en cause, inutile d'insister.
            if error.code < 500 and error.code != 429:
                raise ConfigurationError(f"{name} : lecture refusée (HTTP {error.code})") from None
            reason = f"HTTP {error.code}"
        except (OSError, http.client.HTTPException):
            # Réseau pas encore prêt, DNS, délai dépassé, TLS, réponse coupée.
            reason = "API injoignable"
        except (ValueError, KeyError, TypeError):
            reason = "réponse illisible"
        # Sans limite : après le redémarrage nocturne, le site doit revenir de
        # lui-même dès la fin de la panne, quelle que soit sa durée.
        delay = RETRY_DELAYS[min(attempt, len(RETRY_DELAYS) - 1)]
        attempt += 1
        print(f"{name} : {reason}, nouvel essai dans {delay} s", flush=True)
        time.sleep(delay)
    try:
        return payload.decode("ascii")
    except UnicodeDecodeError:
        raise ConfigurationError(f"{name} : forme inattendue") from None


def supabase_role(key):
    """Rôle porté par une clé Supabase, `None` s'il ne peut pas être lu."""
    if key.startswith("sb_"):
        return {"sb_publishable": "anon", "sb_secret": "service_role"}.get(
            "_".join(key.split("_")[:2])
        )
    try:
        payload = key.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["role"]
    except (ValueError, KeyError, IndexError, TypeError):
        return None


def check_secrets(secrets):
    """Vérifie la forme des secrets et l'absence d'inversion des clés Supabase."""
    patterns = SECRETS | VAPID_SECRET | BACKUP_SECRETS | COCKPIT_SECRET
    for name, value in secrets.items():
        if value != value.strip():
            raise ConfigurationError(f"{name} : espace ou saut de ligne en trop")
        if not re.fullmatch(patterns[name], value):
            raise ConfigurationError(f"{name} : forme inattendue")
    # Clés inversées : les requêtes des utilisateurs partiraient en
    # service_role, donc sans RLS (règle 4). Jamais au bénéfice du doute.
    for name, role in (
        ("SUPABASE_ANON_KEY", "anon"),
        ("SUPABASE_SERVICE_ROLE_KEY", "service_role"),
    ):
        if supabase_role(secrets[name]) != role:
            raise ConfigurationError(f"{name} : ce n'est pas une clé « {role} »")


def render(values):
    """Format de `node --env-file`. Entre apostrophes, Node ne transforme rien."""
    return "".join(f"{name}='{value}'\n" for name, value in values.items())


def write_private(path, content, uid=0):
    """Remplace un fichier d'un coup, en mode 400, sans instant où il serait lisible."""
    temporary = path.with_name(path.name + ".new")
    temporary.unlink(missing_ok=True)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        file.write(content)
        os.fchown(file.fileno(), uid, uid)
    os.replace(temporary, path)


def backup_configuration(settings, secrets):
    """Ce dont la sauvegarde a besoin, et rien d'autre (backup/backup.py)."""
    return {
        "recipient": settings["LUEUR_BACKUP_RECIPIENT"],
        "supabase_url": settings["SUPABASE_URL"],
        "storage_key": secrets["SUPABASE_SERVICE_ROLE_KEY"],
        "database": {
            "host": settings["LUEUR_BACKUP_DB_HOST"],
            "port": "5432",
            "dbname": "postgres",
            "user": settings["LUEUR_BACKUP_DB_USER"],
            "password": secrets["LUEUR_BACKUP_DB_PASSWORD"],
            # Toute la base passe par là : le serveur doit prouver son identité.
            "sslmode": "verify-full",
            "sslrootcert": "/run/lueur/supabase-ca.crt",
        },
        "s3": {
            "region": settings["SCW_REGION"],
            "access_key": settings["LUEUR_BACKUP_S3_ACCESS_KEY"],
            "secret_key": secrets["LUEUR_BACKUP_S3_SECRET_KEY"],
        },
    }


def main():
    """Lit tout, vérifie tout, puis seulement écrit : jamais d'état à moitié neuf."""
    settings = read_settings(SETTINGS_FILE)
    token = read_token(KEY_FILE)
    names = list(SECRETS)
    if "LUEUR_VAPID_PUBLIC_KEY" in settings:
        names += VAPID_SECRET
    backups = "LUEUR_BACKUP_RECIPIENT" in settings
    if backups:
        names += BACKUP_SECRETS
        # Refusé maintenant plutôt que découvert la nuit, sans personne devant.
        if not DATABASE_CA.is_file():
            raise ConfigurationError(f"{DATABASE_CA} manquant")
    cockpit = "LUEUR_COCKPIT_LOGS_URL" in settings
    if cockpit:
        names += COCKPIT_SECRET
    secrets = {name: fetch_secret(name, settings, token) for name in names}
    check_secrets(secrets)

    # Le site ne reçoit que ce qui le concerne.
    private = {"SCW_REGION", "SCW_PROJECT_ID"}.union(
        BACKUP_SETTINGS, BACKUP_SECRETS, COCKPIT_SETTINGS, COCKPIT_SECRET
    )
    site = {k: v for k, v in (FIXED | settings | secrets).items() if k not in private}
    host = settings["LUEUR_SITE_URL"].removeprefix("https://")
    dispatch = secrets["LUEUR_NOTIFICATION_DISPATCH_SECRET"]

    OUTPUT_DIR.mkdir(mode=0o700, exist_ok=True)
    OUTPUT_DIR.chmod(0o700)
    write_private(OUTPUT_DIR / "runtime.conf", render(site), SITE_UID)
    write_private(OUTPUT_DIR / "internal-header", f"Authorization: Bearer {dispatch}\n")
    write_private(OUTPUT_DIR / "site.conf", f"LUEUR_SITE_HOST={host}\n")
    if backups:
        content = json.dumps(backup_configuration(settings, secrets))
        write_private(OUTPUT_DIR / "backup.json", content, BACKUP_UID)
    else:
        (OUTPUT_DIR / "backup.json").unlink(missing_ok=True)
    if cockpit:
        content = json.dumps(
            {
                "url": settings["LUEUR_COCKPIT_LOGS_URL"],
                "token": secrets["LUEUR_COCKPIT_TOKEN"],
                "host": host,
                "keys_expire_on": settings["LUEUR_KEYS_EXPIRE_ON"],
            }
        )
        # root : systemd le remet au service, qui tourne sans droits.
        write_private(OUTPUT_DIR / "cockpit.json", content)
    else:
        (OUTPUT_DIR / "cockpit.json").unlink(missing_ok=True)
    print(f"Configuration écrite ({len(secrets)} secrets).")


if __name__ == "__main__":
    try:
        main()
    except ConfigurationError as error:
        sys.exit(f"ERREUR : {error}")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ERREUR inattendue : {type(error).__name__}")
