#!/usr/bin/env python3
"""Crée et range les secrets du premier déploiement de la bêta (ADR 0054, D3).

À lancer par Thibaut, dans SON terminal, depuis la racine du dépôt :

    python infra/beta/provision-secrets.py --check   ne fait que lire
    python infra/beta/provision-secrets.py           agit, après confirmation

Ce que fait le script :
1. range dans Secret Manager les clés d'API Supabase et trois secrets tirés au
   hasard ;
2. crée la clé d'envoi d'emails, la range, et règle les emails de Supabase ;
3. donne à l'Edge Function le secret d'appel de la révélation ;
4. envoie la configuration Supabase du dépôt, avec les adresses de la bêta ;
5. crée la clé de lecture de l'instance et la dépose par SSH.

Règles :
- aucune valeur affichée, ni passée en argument de commande (la liste des
  programmes est lisible par les autres) ;
- un secret déjà rempli n'est JAMAIS remplacé : relancer reprend où le script
  s'était arrêté ;
- une clé créée mais pas rangée est supprimée aussitôt, même après une coupure ;
- un secret rempli dont la clé n'existe plus arrête le script : rien n'est
  présenté comme prêt s'il ne peut pas marcher ;
- la configuration envoyée est celle d'un commit de `main`, comme le site ;
- les cibles sont cherchées par leur nom exact : l'alpha ne peut pas être visée.

Bibliothèque standard seulement. Hors de portée : clé VAPID, sauvegardes et
Cockpit, réglés plus tard (README).
"""

import argparse
import base64
import hashlib
import http.client
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
API = "https://api.scaleway.com"
REGION = "fr-par"
SCW_PROJECT = "lueur-beta"
INSTANCE = "lueur-beta-site"
SUPABASE_PROJECT = "Lueur - Beta"
MAIL_DOMAIN = "lueur.photo"
SITE_URL = "https://beta.lueur.photo"
SMTP_APPLICATION = "lueur-beta-smtp"
READER_APPLICATION = "lueur-beta-instance"
SSH_KEY = Path.home() / ".ssh" / "lueur_beta"
KEY_FILE = "/etc/lueur/secret-manager-token"
KEY_LIFETIME = timedelta(days=365)
TIMEOUT = 180
UUID = r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}"

# Valeurs connues du script : effacées de tout texte affiché (voir `redact`).
_KNOWN = set()


class ProvisionError(Exception):
    """Arrêt expliqué à l'utilisateur. Le message ne contient jamais de valeur."""


def remember(value):
    """Note une valeur secrète, pour qu'elle ne puisse plus être affichée."""
    _KNOWN.add(value)
    return value


def redact(text):
    """Efface les valeurs secrètes d'un texte venu d'un autre programme."""
    for value in _KNOWN:
        text = text.replace(value, "•••")
    return text


def _stop(process):
    """Arrête un programme et ceux qu'il a lancés.

    Sous Windows, `pnpm` est un script : tuer son interpréteur laisserait la CLI
    Supabase continuer, avec le fichier du secret ouvert.
    """
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True, check=False
        )
    process.kill()


def execute(label, command, stdin, env):
    """Lance un programme et attend sa fin. Renvoie (code, sortie, erreurs)."""
    program = shutil.which(command[0])
    if not program:
        raise ProvisionError(f"{command[0]} est introuvable")
    with subprocess.Popen(
        [program, *command[1:]],
        cwd=ROOT,
        env=os.environ | (env or {}),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as process:
        try:
            output, errors = process.communicate(stdin or b"", timeout=TIMEOUT)
        except subprocess.TimeoutExpired:
            _stop(process)
            raise ProvisionError(f"{label} : pas de réponse en {TIMEOUT} s") from None
        except BaseException:
            _stop(process)
            raise
    return process.returncode, output, errors


def run(label, command, *, stdin=None, env=None, show_error=False):
    """Lance un programme et renvoie sa sortie.

    La sortie n'est jamais affichée : elle peut porter une clé neuve, que
    `redact` ne connaît pas encore. `show_error` est réservé aux commandes qui
    n'en créent pas.
    """
    code, output, errors = execute(label, command, stdin, env)
    if code != 0:
        detail = ""
        if show_error:
            detail = "\n" + redact((output + errors).decode("utf-8", "replace"))[-1500:]
        raise ProvisionError(f"{label} : échec (code {code}){detail}")
    return output


def parse(label, text):
    """Lit une réponse JSON. L'erreur ne cite pas la réponse, qui peut être secrète."""
    try:
        return json.loads(text)
    except ValueError:
        raise ProvisionError(f"{label} : réponse illisible") from None


def scw(label, *arguments):
    """Appelle la CLI Scaleway (session de Thibaut) et lit sa réponse JSON."""
    output = run(label, ["scw", *arguments, "-o", "json"])
    return parse(label, output or b"null")


def supabase(label, *arguments, env=None, show_error=False):
    """Appelle la CLI Supabase et lit la réponse JSON, précédée ou non de texte."""
    command = ["pnpm", "exec", "supabase", *arguments, "--output-format", "json"]
    output = run(label, command, env=env, show_error=show_error).decode("utf-8", "replace")
    start = output.find("{")
    return parse(label, output[start:]) if start >= 0 else {}


def only(label, items, **expected):
    """Renvoie l'unique élément qui porte ces champs. Aucun ou plusieurs : arrêt."""
    found = [i for i in items if all(i.get(k) == v for k, v in expected.items())]
    if len(found) != 1:
        raise ProvisionError(f"{label} : {len(found)} trouvé(s), un seul attendu")
    return found[0]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse les redirections : urllib renverrait la clé au nouvel hôte."""

    def redirect_request(self, *_args, **_kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


class Vault:
    """Secret Manager, dossier /site.

    Par l'API et non par `scw` : la CLI voudrait la valeur en argument, ou dans
    un fichier.
    """

    def __init__(self, project_id, token):
        self._token = token
        self._base = f"{API}/secret-manager/v1beta1/regions/{REGION}/secrets"
        listed = scw(
            "Liste des secrets", "secret", "secret", "list",
            f"project-id={project_id}", f"region={REGION}",
        )
        self._items = {s["name"]: s for s in listed if s["path"] == "/site"}

    def _call(self, name, suffix, body=None):
        """Un appel à l'API. Seul le code HTTP d'une erreur est affiché."""
        url = f"{self._base}/{self._items[name]['id']}/versions{suffix}"
        request = urllib.request.Request(
            url,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"X-Auth-Token": self._token, "Content-Type": "application/json"},
        )
        try:
            with _OPENER.open(request, timeout=20) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise ProvisionError(f"{name} : refusé (HTTP {error.code})") from None
        except (OSError, http.client.HTTPException):
            raise ProvisionError(f"{name} : API Scaleway injoignable") from None
        except ValueError:
            raise ProvisionError(f"{name} : réponse illisible") from None

    def filled(self, name):
        """Vrai si le secret a une version active. Une version désactivée ne compte pas."""
        if name not in self._items:
            raise ProvisionError(f"{name} : secret absent de Secret Manager")
        versions = self._call(name, "?page_size=100")["versions"]
        return any(version["status"] == "enabled" for version in versions)

    def read(self, name):
        """Relit la valeur, pour la donner à Supabase lors d'une reprise."""
        data = self._call(name, "/latest_enabled/access")["data"]
        return remember(base64.b64decode(data).decode("ascii"))

    def store(self, name, value):
        """Range une version, puis vérifie qu'elle se relit à l'identique."""
        if self.filled(name):
            raise ProvisionError(f"{name} : déjà rempli, jamais remplacé")
        encoded = base64.b64encode(value.encode("ascii")).decode()
        self._call(name, "", {"data": encoded})
        if self.read(name) != value:
            raise ProvisionError(f"{name} : relu différent de la valeur envoyée")
        print(f"  {name} : rangé")


def find_targets():
    """Retrouve toutes les cibles par leur nom, sans rien modifier."""
    project = only(
        "Projet Scaleway", scw("Projets Scaleway", "account", "project", "list"), name=SCW_PROJECT
    )
    server = only(
        "Instance",
        scw(
            "Instances", "instance", "server", "list",
            f"project-id={project['id']}", f"zone={REGION}-1",
        ),
        name=INSTANCE,
    )
    applications = scw("Applications IAM", "iam", "application", "list")
    domain = only("Domaine d'envoi", scw("Domaines", "tem", "domain", "list"), name=MAIL_DOMAIN)
    if domain["status"] != "checked":
        raise ProvisionError(f"{MAIL_DOMAIN} n'est pas vérifié chez Scaleway")
    projects = supabase("Projets Supabase", "projects", "list")["projects"]
    ref = only("Projet Supabase", projects, name=SUPABASE_PROJECT)["ref"]
    # Le dépôt est lié à l'alpha, qui porte les vraies données : second
    # contrôle, car un nom de projet se change dans la console.
    linked = ROOT / "supabase" / ".temp" / "project-ref"
    if not re.fullmatch(r"[a-z]{20}", ref) or (
        linked.exists() and linked.read_text(encoding="utf-8").strip() == ref
    ):
        raise ProvisionError("Projet Supabase : c'est celui auquel le dépôt est lié (l'alpha ?)")
    return {
        "project_id": project["id"],
        "address": server["public_ips"][0]["address"],
        "smtp_application": only("Application", applications, name=SMTP_APPLICATION)["id"],
        "reader_application": only("Application", applications, name=READER_APPLICATION)["id"],
        # Chez Scaleway, l'utilisateur SMTP est le projet qui porte le domaine.
        "smtp_user": domain["project_id"],
        "ref": ref,
    }


def ssh(label, address, command, stdin=None):
    """Lance une commande sur l'instance, dont l'empreinte doit être déjà connue."""
    return run(
        label,
        [
            "ssh", "-i", str(SSH_KEY), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
            f"root@{address}", command,
        ],
        stdin=stdin,
    )


def reader_key_present(address):
    """Vrai si l'instance a déjà sa clé de lecture."""
    answer = ssh("Connexion à l'instance", address, f"test -s {KEY_FILE} && echo oui || echo non")
    return answer.strip() == b"oui"


def reader_key_is(address, value):
    """Vrai si l'instance a exactement cette clé. Seule son empreinte circule."""
    answer = ssh("Contrôle de la clé", address, f"sha256sum < {KEY_FILE}")
    return answer.split()[:1] == [hashlib.sha256(value.encode()).hexdigest().encode()]


def application_keys(application_id):
    """Clés d'API d'une application, expirées comprises."""
    return scw("Clés d'API", "iam", "api-key", "list", f"bearer-id={application_id}") or []


def require_live_key(application_id, name, repair):
    """Un secret rempli ne vaut rien si sa clé a été supprimée ou a expiré : arrêt."""
    now = datetime.now(timezone.utc)
    for key in application_keys(application_id):
        expires = key.get("expires_at")
        if not expires or datetime.fromisoformat(expires) > now:
            return
    raise ProvisionError(f"{name} n'a plus de clé valable, mais l'ancienne est encore rangée. {repair}")


def delete_all_keys(application_id, name):
    """Supprime les clés de l'application, après un échec.

    Toutes, et non celle que l'on connaît : après une coupure, Scaleway peut
    avoir créé une clé sans que sa réponse nous parvienne. `with_new_key` a
    vérifié juste avant qu'il n'y en avait aucune.
    """
    try:
        keys = application_keys(application_id)
        if not keys:
            # Une création restée sans réponse peut encore aboutir chez Scaleway.
            print(f"  À VÉRIFIER : {name} ne doit avoir aucune clé (console Scaleway, IAM).")
        for key in keys:
            scw("Suppression de la clé", "iam", "api-key", "delete", key["access_key"])
            print(f"  Clé de {name} supprimée, car elle n'a pas pu être rangée.")
    except BaseException:  # second Ctrl+C compris : l'avertissement doit s'afficher
        print(
            f"  À FAIRE : console Scaleway, IAM, Applications, {name}, API keys : "
            "supprimer toutes les clés."
        )


def with_new_key(application_id, name, description, use, holds):
    """Crée une clé d'API, la confie à `use`, puis vérifie avec `holds` qu'elle est rangée."""
    if application_keys(application_id):
        raise ProvisionError(
            f"{name} a déjà une clé, mais elle n'est pas rangée. Supprime-la dans la console "
            "Scaleway (IAM, Applications, API keys), puis relance."
        )
    expires = datetime.now(timezone.utc) + KEY_LIFETIME
    value = None
    try:
        created = scw(
            f"Clé de {name}", "iam", "api-key", "create", f"application-id={application_id}",
            f"description={description}", f"expires-at={expires.strftime('%Y-%m-%dT%H:%M:%SZ')}",
        )
        value = remember(created["secret_key"])
        if not re.fullmatch(UUID, value):
            raise ProvisionError(f"Clé de {name} : forme inattendue")
        use(value)
        if not holds(value):
            raise ProvisionError(f"Clé de {name} : relue différente de la clé créée")
    except BaseException:
        # Ctrl+C compris. Une coupure peut arriver APRÈS le rangement : supprimer
        # la clé laisserait alors une valeur morte prise pour une bonne.
        stored = False
        try:
            stored = value is not None and holds(value)
        except BaseException:  # pylint: disable=broad-except
            pass
        if stored:
            print(f"  Clé de {name} : bien rangée malgré l'arrêt, conservée.")
        else:
            delete_all_keys(application_id, name)
        raise
    print(f"  Clé de {name} : expire le {expires:%Y-%m-%d}")


def main_commit():
    """Commit courant, s'il est un état de `main` (même règle que deploy.sh)."""
    run("Lecture de main", ["git", "fetch", "--quiet", "origin", "main"])
    commit = run("Commit", ["git", "rev-parse", "--verify", "HEAD^{commit}"]).decode().strip()
    # --first-parent : pas un commit intermédiaire d'une PR.
    states = run("États de main", ["git", "rev-list", "--first-parent", "origin/main"]).decode()
    if commit not in states.split():
        raise ProvisionError("le commit courant n'est pas un état de main : git switch main, git pull")
    if run("Dépôt", ["git", "status", "--porcelain", "--", "supabase", "infra/beta"]).strip():
        raise ProvisionError("supabase/ ou infra/beta/ a des changements non commités")
    return commit


def beta_configuration(text, smtp_user):
    """Adapte `config.jsonc` à la bêta. Chaque réglage doit s'y trouver une fois."""
    smtp = {
        "enabled": True,
        "host": "smtp.tem.scaleway.com",
        "port": 465,
        "user": smtp_user,
        # Lu dans l'environnement par la CLI : jamais écrit dans le fichier.
        "pass": "env(LUEUR_SMTP_PASSWORD)",
        "admin_email": f"noreply@{MAIL_DOMAIN}",
        "sender_name": "Lueur",
    }
    replacements = (
        (r'"site_url":\s*"[^"]*"', f'"site_url": "{SITE_URL}"'),
        (
            r'"additional_redirect_urls":\s*\[[^\]]*\]',
            f'"additional_redirect_urls": ["{SITE_URL}/auth/callback**"]',
        ),
        # 2 par heure est une valeur de développement : inscriptions bloquées.
        (r'"email_sent":\s*\d+', '"email_sent": 30'),
        # Valeur de développement, que `secrets set` enverrait à la fonction.
        (r'"LUEUR_REVEAL_CALLER_SECRET":\s*"[^"]*",?', ""),
        (r'"double_confirm_changes":', f'"smtp": {json.dumps(smtp)},\n      "double_confirm_changes":'),
    )
    for pattern, replacement in replacements:
        text, count = re.subn(pattern, lambda _match, new=replacement: new, text)
        if count != 1:
            raise ProvisionError(f"config.jsonc : {count} fois {pattern}, une seule attendue")
    # Les emails d'abord : sans eux, l'offre gratuite refuse nos modèles, et
    # tout l'envoi avec. La CLI laisse inchangé ce que le fichier ne cite pas.
    first = {
        "project_id": "lueur",
        "auth": {"rate_limit": {"email_sent": 30}, "email": {"smtp": smtp}},
    }
    return json.dumps(first), text


def push_configuration(targets, smtp_password):
    """Envoie à Supabase la configuration du commit vérifié, adaptée à la bêta."""
    archive = run("Lecture du dépôt", ["git", "archive", targets["commit"], "supabase"])
    with tempfile.TemporaryDirectory(prefix="lueur-beta-") as folder:
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(folder, filter="data")
        path = Path(folder) / "supabase" / "config.jsonc"
        steps = beta_configuration(path.read_text(encoding="utf-8"), targets["smtp_user"])
        # Dossier neuf, donc lié à aucun projet : un oubli de cible échouerait
        # au lieu d'atteindre l'alpha, liée au dépôt.
        for label, content in zip(("Emails de Supabase", "Configuration Supabase"), steps):
            path.write_text(content, encoding="utf-8")
            supabase(
                label, "config", "push", "--yes", f"--remote={targets['ref']}",
                "--workdir", folder,
                env={"LUEUR_SMTP_PASSWORD": smtp_password},
                show_error=True,
            )
            print(f"  {label} : envoyé")
        # Une réponse « réussi » ne suffit pas : on relit ce que Supabase applique.
        compared = supabase(
            "Relecture de la configuration", "config", "diff", f"--remote={targets['ref']}",
            "--workdir", folder,
            env={"LUEUR_SMTP_PASSWORD": smtp_password},
        )
    remaining = [
        ".".join(change["path"])
        for change in compared["changes"]
        # Le pooler ne se règle pas ainsi ; « aucune règle » vaut « vide ».
        if change["declared"] and change["path"][0] in ("api", "auth", "storage")
        and (change["local"] or change["remote"])
    ]
    if remaining:
        raise ProvisionError("Configuration non appliquée : " + ", ".join(remaining))
    print("  Configuration relue : conforme (API, Auth, Storage)")


def function_secrets(ref):
    """Noms et empreintes des secrets de l'Edge Function (jamais les valeurs)."""
    listed = supabase("Secrets de Supabase", "secrets", "list", f"--remote={ref}")["secrets"]
    return {s["name"]: s.get("value") for s in listed}


def set_function_secret(ref, name, value):
    """Donne un secret à l'Edge Function, s'il n'y est pas déjà."""
    expected = hashlib.sha256(value.encode()).hexdigest()
    present = function_secrets(ref)
    current = present.get(name)
    # Présent sans empreinte lisible : traité comme différent, jamais remplacé.
    if name in present and current != expected:
        raise ProvisionError(
            f"{name} : Supabase en a un AUTRE. Le supprimer dans la console (Edge Functions, "
            "Secrets), puis relancer."
        )
    if current == expected:
        print(f"  {name} : déjà dans Supabase, identique")
        return
    # La CLI n'accepte qu'un argument (visible) ou un fichier : le fichier vit
    # quelques secondes, dans un dossier privé. Dossier de travail vide, sinon
    # la CLI ajouterait la valeur de développement de config.jsonc.
    with tempfile.TemporaryDirectory(prefix="lueur-beta-", ignore_cleanup_errors=True) as folder:
        path = Path(folder) / "function-secret.txt"
        try:
            path.write_text(f"{name}={value}\n", encoding="ascii", newline="\n")
            supabase(
                name, "secrets", "set", "--env-file", str(path), f"--remote={ref}",
                "--workdir", folder, show_error=True,
            )
        finally:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                print(f"  À FAIRE : supprimer ce fichier, il contient un secret : {path}")
    if function_secrets(ref).get(name) != expected:
        raise ProvisionError(f"{name} : absent ou différent dans Supabase après l'envoi")
    print(f"  {name} : donné à Supabase")


def jwt_role(key):
    """Rôle porté par une clé Supabase au format JWT, `None` s'il est illisible."""
    try:
        payload = key.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["role"]
    except (ValueError, KeyError, IndexError, TypeError):
        return None


def supabase_api_keys(ref):
    """Clés `anon` et `service_role` (format JWT, exigé par l'Edge Function)."""
    listed = supabase("Clés Supabase", "projects", "api-keys", f"--remote={ref}")["keys"]
    keys = {}
    for role in ("anon", "service_role"):
        keys[role] = remember(only(f"Clé {role}", listed, id=role)["api_key"])
        # Inversées, les requêtes des utilisateurs partiraient sans RLS (règle 4).
        if jwt_role(keys[role]) != role:
            raise ProvisionError(f"Clé {role} : forme ou rôle inattendu")
    return keys


def urlsafe_secret():
    """32 octets au hasard, sans caractère à protéger dans un en-tête HTTP."""
    return secrets.token_urlsafe(32)


def provision(targets, vault):
    """Remplit tout ce qui manque. Chaque étape peut être reprise."""
    print("\nSecrets du site")
    names = ("SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY")
    if not all(vault.filled(name) for name in names):
        keys = supabase_api_keys(targets["ref"])
        for name, role in zip(names, ("anon", "service_role")):
            if not vault.filled(name):
                vault.store(name, keys[role])
    generators = {
        "LUEUR_SERVER_SECRET": lambda: base64.b64encode(secrets.token_bytes(32)).decode(),
        "LUEUR_NOTIFICATION_DISPATCH_SECRET": urlsafe_secret,
        "LUEUR_REVEAL_CALLER_SECRET": urlsafe_secret,
    }
    for name, generate in generators.items():
        if not vault.filled(name):
            vault.store(name, remember(generate()))

    print("\nEmails et Supabase")
    if vault.filled("LUEUR_SMTP_PASSWORD"):
        require_live_key(
            targets["smtp_application"], SMTP_APPLICATION,
            "Désactive la version de LUEUR_SMTP_PASSWORD (Secret Manager), puis relance.",
        )
    else:
        with_new_key(
            targets["smtp_application"], SMTP_APPLICATION, "Emails de la beta",
            lambda value: vault.store("LUEUR_SMTP_PASSWORD", value),
            lambda value: vault.filled("LUEUR_SMTP_PASSWORD")
            and vault.read("LUEUR_SMTP_PASSWORD") == value,
        )
    name = "LUEUR_REVEAL_CALLER_SECRET"
    set_function_secret(targets["ref"], name, vault.read(name))
    push_configuration(targets, vault.read("LUEUR_SMTP_PASSWORD"))

    print("\nClé de lecture de l'instance")
    if reader_key_present(targets["address"]):
        require_live_key(
            targets["reader_application"], READER_APPLICATION,
            f"Supprime {KEY_FILE} sur l'instance, puis relance.",
        )
        print("  déjà en place")
        return
    # Forme vérifiée avant `mv` : jamais de clé tronquée prise pour une bonne.
    write = (
        "set -e; umask 077; install -d -m 700 /etc/lueur; "
        f"cat > {KEY_FILE}.new; grep -Eqx '{UUID}' {KEY_FILE}.new; mv {KEY_FILE}.new {KEY_FILE}"
    )
    with_new_key(
        targets["reader_application"], READER_APPLICATION, "Lecture des secrets par l'instance",
        lambda value: ssh("Dépôt de la clé", targets["address"], write, value.encode()),
        lambda value: reader_key_is(targets["address"], value),
    )


def report(targets, vault):
    """Affiche les cibles et ce qui est déjà fait. Lecture seule."""
    print(f"Projet Scaleway  : {SCW_PROJECT}")
    print(f"Instance         : {INSTANCE} ({targets['address']})")
    print(f"Projet Supabase  : {SUPABASE_PROJECT} ({targets['ref']})")
    for name in (
        "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "LUEUR_SERVER_SECRET",
        "LUEUR_NOTIFICATION_DISPATCH_SECRET", "LUEUR_REVEAL_CALLER_SECRET", "LUEUR_SMTP_PASSWORD",
    ):
        print(f"  {name:<36} {'déjà rempli' if vault.filled(name) else 'à remplir'}")
    in_supabase = "LUEUR_REVEAL_CALLER_SECRET" in function_secrets(targets["ref"])
    print(f"  {'Secret de la fonction Supabase':<36} {'déjà donné' if in_supabase else 'à donner'}")
    present = reader_key_present(targets["address"])
    print(f"  {'Clé de lecture sur l’instance':<36} {'déjà en place' if present else 'à créer'}")


def main():
    """Cherche les cibles, les montre, demande confirmation, puis agit."""
    parser = argparse.ArgumentParser(description="Secrets du premier déploiement de la bêta")
    parser.add_argument("--check", action="store_true", help="ne fait que lire")
    arguments = parser.parse_args()
    print("Recherche des cibles…")
    targets = find_targets()
    token = remember(run("Clé de la CLI Scaleway", ["scw", "config", "get", "secret-key"]).decode().strip())
    if not re.fullmatch(UUID, token):
        raise ProvisionError("Clé de la CLI Scaleway illisible (scw login ?)")
    vault = Vault(targets["project_id"], token)
    report(targets, vault)
    if arguments.check:
        return
    targets["commit"] = main_commit()
    print("\nLe script va remplir ce qui manque, créer au plus deux clés d'API valables un an")
    print("et envoyer la configuration à ce projet Supabase. Aucune valeur ne sera affichée.")
    if input("Taper « oui » pour continuer : ").strip() != "oui":
        raise ProvisionError("abandon, rien n'a été modifié")
    provision(targets, vault)
    print("\nTerminé.")


if __name__ == "__main__":
    # Terminal Windows : sinon, les accents feraient échouer l'affichage.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except ProvisionError as error:
        sys.exit(f"ARRÊT : {error}")
    except KeyboardInterrupt:
        sys.exit("ARRÊT : interrompu. Relancer reprend où le script s'était arrêté.")
    except Exception as error:  # pylint: disable=broad-except
        # Le type seulement : un message d'exception peut citer une valeur.
        sys.exit(f"ARRÊT inattendu : {type(error).__name__}")
