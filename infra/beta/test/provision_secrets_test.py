"""Essais de provision-secrets.py avec de faux services : aucun réseau.

    python infra/beta/test/provision_secrets_test.py

Les faux services gardent leur état d'un lancement à l'autre, pour vérifier la
reprise. Tout ce qui est affiché est contrôlé : aucune valeur ne doit y figurer.
"""

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import re
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location(
    "provision_secrets", ROOT / "infra/beta/provision-secrets.py"
)
script = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(script)

SITE_SECRETS = (
    "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "LUEUR_SERVER_SECRET",
    "LUEUR_NOTIFICATION_DISPATCH_SECRET", "LUEUR_REVEAL_CALLER_SECRET", "LUEUR_SMTP_PASSWORD",
)
BETA, ALPHA = "b" * 20, "a" * 20
COMMIT = "c" * 40


def fake_jwt(role):
    """Clé Supabase factice, mais de la bonne forme."""
    payload = base64.urlsafe_b64encode(json.dumps({"role": role}).encode()).decode().rstrip("=")
    return f"eyJhbGciOiJub25lIn0.{payload}.signature-{role}"


CONFIG = (ROOT / "supabase/config.jsonc").read_text(encoding="utf-8")


class World:
    """Faux Scaleway, Supabase et instance."""

    def __init__(self):
        self.values = {}
        self.keys = {}
        self.function = {}
        self.instance = b""
        self.pushed = []
        self.commands = []
        # Pannes : commande contenant ce texte, avant ou APRÈS son effet.
        self.fail = None
        self.fail_after = None
        self.error = script.ProvisionError("échec simulé")
        self.disabled = set()
        self.commits = COMMIT
        self.changes = b""
        self.roles = ("anon", "service_role")
        self.differences = []

    def run(self, label, command, *, stdin=None, env=None, show_error=False):
        """Remplace `run` : reconnaît la commande et répond comme l'original."""
        self.commands.append(command)
        line = " ".join(command)
        if self.fail and self.fail in line:
            raise self.error
        answer = self._answer(command, line, stdin, env)
        if self.fail_after and self.fail_after in line:
            raise self.error
        return answer

    def _answer(self, command, line, stdin, env):
        if command[0] == "git":
            return {
                "fetch": lambda: b"", "status": lambda: self.changes, "archive": self._archive,
                "rev-parse": lambda: COMMIT.encode() + b"\n",
                "rev-list": lambda: self.commits.encode() + b"\n",
            }[command[1]]()
        if command[0] == "ssh":
            if "sha256sum" in command[-1]:
                return hashlib.sha256(self.instance).hexdigest().encode() + b"  -\n"
            if stdin is None:
                return b"oui\n" if self.instance else b"non\n"
            self.instance = stdin
            return b""
        if command[:2] == ["scw", "config"]:
            return b"00000000-0000-4000-8000-000000000000\n"
        return json.dumps(self._json(command, line, env)).encode()

    @staticmethod
    def _archive():
        """Le vrai fichier de configuration du dossier de travail, archivé."""
        import tarfile  # pylint: disable=import-outside-toplevel

        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            data = CONFIG.encode()
            info = tarfile.TarInfo("supabase/config.jsonc")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        return buffer.getvalue()

    def _json(self, command, line, env):
        if "account project list" in line:
            return [{"name": "dev", "id": "p-dev"}, {"name": "lueur-beta", "id": "p-beta"}]
        if "instance server list" in line:
            return [{"name": "lueur-beta-site", "public_ips": [{"address": "192.0.2.1"}]}]
        if "application list" in line:
            return [
                {"name": "lueur-alpha-smtp", "id": "a-alpha"},
                {"name": "lueur-beta-smtp", "id": "a-smtp"},
                {"name": "lueur-beta-instance", "id": "a-reader"},
            ]
        if "tem domain list" in line:
            return [{"name": "lueur.photo", "status": "checked", "project_id": "p-dev"}]
        if "secret secret list" in line:
            return [
                {"name": n, "id": n, "path": "/site", "version_count": 0}
                for n in SITE_SECRETS
            ]
        if "api-key list" in line:
            owner = line.split("bearer-id=")[1].split()[0]
            return [k for k in self.keys.values() if k["owner"] == owner]
        if "api-key create" in line:
            owner = line.split("application-id=")[1].split()[0]
            access = f"SCW{len(self.commands):017d}"
            secret = f"{len(self.commands):08x}-1111-4111-8111-111111111111"
            self.keys[access] = {"owner": owner, "access_key": access, "secret_key": secret}
            return self.keys[access]
        if "api-key delete" in line:
            del self.keys[command[4]]
            return None
        if "projects list" in line:
            return {"projects": [
                {"name": "Lueur - Alpha", "ref": ALPHA}, {"name": "Lueur - Beta", "ref": BETA},
            ]}
        # Tout le reste vise un projet Supabase : jamais un autre que la bêta.
        assert f"--remote={BETA}" in line, line
        if "api-keys" in line:
            return {"keys": [
                {"id": name, "api_key": fake_jwt(role)}
                for name, role in zip(("anon", "service_role"), self.roles)
            ]}
        if "secrets list" in line:
            return {"secrets": [
                {"name": n, "value": hashlib.sha256(v.encode()).hexdigest()}
                for n, v in self.function.items()
            ]}
        if "secrets set" in line:
            path = Path(command[command.index("--env-file") + 1])
            name, _, value = path.read_text(encoding="ascii").strip().partition("=")
            self.function[name] = value
            return {}
        if "config diff" in line:
            return {"changes": self.differences}
        if "config push" in line:
            folder = Path(command[command.index("--workdir") + 1])
            text = (folder / "supabase/config.jsonc").read_text(encoding="utf-8")
            self.pushed.append((text, env["LUEUR_SMTP_PASSWORD"]))
            return {}
        raise AssertionError(f"commande imprévue : {line}")

    def call(self, vault, name, suffix, body=None):
        """Remplace l'API de Secret Manager."""
        del vault
        if body:
            if self.fail == f"store {name}":
                raise self.error
            self.values[name] = base64.b64decode(body["data"]).decode()
            self.disabled.discard(name)
            if self.fail_after == f"store {name}":
                raise self.error
            return {}
        if suffix.startswith("?"):
            status = "disabled" if name in self.disabled else "enabled"
            return {"versions": [{"status": status}] if name in self.values else []}
        assert suffix == "/latest_enabled/access"
        return {"data": base64.b64encode(self.values[name].encode()).decode()}


class ProvisionTest(unittest.TestCase):
    """Un monde neuf par essai."""

    def setUp(self):
        self.world = World()

    def launch(self, *arguments, answer="oui"):
        """Lance le script entier. Renvoie le texte affiché et l'arrêt éventuel."""
        output, stopped = io.StringIO(), None
        with (
            mock.patch.object(script, "run", self.world.run),
            mock.patch.object(script.Vault, "_call", lambda v, *a: self.world.call(v, *a)),
            mock.patch("sys.argv", ["provision-secrets.py", *arguments]),
            mock.patch("builtins.input", lambda _prompt: answer),
            contextlib.redirect_stdout(output),
        ):
            try:
                script.main()
            except (script.ProvisionError, KeyboardInterrupt) as error:
                stopped = str(error) or "interrompu"
        text = output.getvalue() + (stopped or "")
        self.assert_nothing_leaks(text)
        return text, stopped

    def assert_nothing_leaks(self, text):
        """Aucune valeur affichée, ni passée en argument de commande."""
        known = [*self.world.values.values(), *self.world.function.values()]
        known += [k["secret_key"] for k in self.world.keys.values()]
        for value in known:
            self.assertNotIn(value, text)
            self.assertFalse(any(value in " ".join(c) for c in self.world.commands))

    def test_first_run_fills_everything(self):
        _, stopped = self.launch()
        self.assertIsNone(stopped)
        self.assertEqual(set(self.world.values), set(SITE_SECRETS))
        # Mêmes formes que celles exigées par l'instance.
        fetch = (ROOT / "infra/beta/instance/fetch-secrets.py").read_text(encoding="utf-8")
        for name in SITE_SECRETS[2:]:
            pattern = re.search(rf'"{name}": r"(.+)",', fetch).group(1)
            self.assertRegex(self.world.values[name], rf"\A(?:{pattern})\Z")
        self.assertEqual(
            self.world.function,
            {"LUEUR_REVEAL_CALLER_SECRET": self.world.values["LUEUR_REVEAL_CALLER_SECRET"]},
        )
        owners = {k["owner"]: k["secret_key"] for k in self.world.keys.values()}
        self.assertEqual(owners["a-smtp"], self.world.values["LUEUR_SMTP_PASSWORD"])
        self.assertEqual(owners["a-reader"].encode(), self.world.instance)
        self.assertEqual(len({*self.world.values.values()}), len(SITE_SECRETS))

    def test_configuration_targets_the_beta(self):
        self.launch()
        (first, password), (full, _) = self.world.pushed
        self.assertEqual(password, self.world.values["LUEUR_SMTP_PASSWORD"])
        self.assertEqual(json.loads(first)["auth"]["email"]["smtp"]["user"], "p-dev")
        self.assertIn('"site_url": "https://beta.lueur.photo"', full)
        self.assertIn('["https://beta.lueur.photo/auth/callback**"]', full)
        self.assertIn('"pass": "env(LUEUR_SMTP_PASSWORD)"', full)
        self.assertNotIn("lueur-local-dev-reveal-caller-not-a-secret", full)
        self.assertNotIn(password, first + full)

    def test_second_run_changes_no_value(self):
        self.launch()
        before = dict(self.world.values), dict(self.world.keys), self.world.instance
        _, stopped = self.launch()
        self.assertIsNone(stopped)
        self.assertEqual(before, (self.world.values, self.world.keys, self.world.instance))

    def test_unstored_key_is_deleted_then_resumed(self):
        self.world.fail = "store LUEUR_SMTP_PASSWORD"
        self.assertIsNotNone(self.launch()[1])
        self.assertEqual(self.world.keys, {})
        self.world.fail = None
        self.assertIsNone(self.launch()[1])
        self.assertEqual(len(self.world.keys), 2)

    def test_undelivered_reader_key_is_deleted(self):
        self.world.fail = "umask"
        self.assertIsNotNone(self.launch()[1])
        self.assertEqual([k["owner"] for k in self.world.keys.values()], ["a-smtp"])

    def test_orphan_key_stops(self):
        self.world.keys["SCWORPHAN"] = {
            "owner": "a-smtp", "access_key": "SCWORPHAN", "secret_key": "inconnue-ailleurs",
        }
        _, stopped = self.launch()
        self.assertIn("a déjà une clé", stopped)
        self.assertEqual(list(self.world.keys), ["SCWORPHAN"])

    def test_interruption_after_storage_keeps_the_key(self):
        for step in ("store LUEUR_SMTP_PASSWORD", "umask"):
            for error in (script.ProvisionError("coupure"), KeyboardInterrupt()):
                with self.subTest(step=step, error=type(error).__name__):
                    self.world = World()
                    self.world.fail_after, self.world.error = step, error
                    text, stopped = self.launch()
                    self.assertIsNotNone(stopped)
                    self.assertIn("conservée", text)
                    self.world.fail_after = None
                    self.assertIsNone(self.launch()[1])
                    # Les clés rangées sont celles qui existent.
                    alive = {k["owner"]: k["secret_key"] for k in self.world.keys.values()}
                    self.assertEqual(alive["a-smtp"], self.world.values["LUEUR_SMTP_PASSWORD"])
                    self.assertEqual(alive["a-reader"].encode(), self.world.instance)
                    self.assertEqual(len(self.world.keys), 2)

    def test_key_created_without_answer_is_deleted(self):
        for error in (script.ProvisionError("délai"), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__):
                self.world = World()
                self.world.fail_after, self.world.error = "api-key create", error
                self.assertIsNotNone(self.launch()[1])
                self.assertEqual(self.world.keys, {})

    def test_failed_deletion_is_announced(self):
        for error in (script.ProvisionError("délai"), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__):
                self.world = World()
                self.world.error = error
                self.world.fail_after, self.world.fail = "api-key create", "api-key delete"
                text, _ = self.launch()
                self.assertIn("À FAIRE", text)
                self.assertIn("lueur-beta-smtp", text)

    def test_dead_key_stops_until_repaired(self):
        self.launch()
        self.world.keys = {a: k for a, k in self.world.keys.items() if k["owner"] != "a-smtp"}
        self.assertIn("Désactive la version", self.launch()[1])
        self.world.disabled.add("LUEUR_SMTP_PASSWORD")
        self.assertIsNone(self.launch()[1])
        # Même chose pour une clé de lecture expirée sur l'instance.
        for key in self.world.keys.values():
            if key["owner"] == "a-reader":
                key["expires_at"] = "2020-01-01T00:00:00Z"
        self.assertIn("Supprime /etc/lueur", self.launch()[1])

    def test_other_function_secret_stops(self):
        self.world.function["LUEUR_REVEAL_CALLER_SECRET"] = "valeur-venue-d-ailleurs"
        self.assertIn("AUTRE", self.launch()[1])
        self.assertEqual(self.world.pushed, [])

    def test_only_a_clean_main_is_sent(self):
        self.world.commits = "d" * 40
        self.assertIn("main", self.launch()[1])
        self.world.commits, self.world.changes = COMMIT, b" M supabase/config.jsonc\n"
        self.assertIn("non commités", self.launch()[1])
        self.assertEqual((self.world.values, self.world.keys), ({}, {}))

    def test_swapped_supabase_keys_are_refused(self):
        self.world.roles = ("service_role", "anon")
        self.assertIn("rôle inattendu", self.launch()[1])
        self.assertEqual(self.world.values, {})

    def test_unapplied_configuration_stops(self):
        self.world.differences = [
            {"path": ["auth", "jwt_expiry"], "declared": True, "local": 900, "remote": 3600},
        ]
        self.assertIn("auth.jwt_expiry", self.launch()[1])

    def test_timeout_and_unreadable_answer_do_not_quote(self):
        with (
            mock.patch.object(script, "TIMEOUT", 1),
            self.assertRaises(script.ProvisionError) as late,
        ):
            script.execute("Essai", ["python", "-c", "import time; time.sleep(30)"], None, None)
        self.assertIn("pas de réponse", str(late.exception))
        with self.assertRaises(script.ProvisionError) as unreadable:
            script.parse("Essai", b"valeur-secrete")
        self.assertNotIn("valeur-secrete", str(unreadable.exception))

    def test_check_and_refusal_change_nothing(self):
        self.assertIsNone(self.launch("--check")[1])
        self.assertIn("abandon", self.launch(answer="o")[1])
        self.assertEqual((self.world.values, self.world.keys, self.world.pushed), ({}, {}, []))

    def test_error_text_is_redacted(self):
        script.remember("valeur-tres-secrete")
        failure = (1, b"pass=valeur-tres-secrete", b"refus")
        with mock.patch.object(script, "execute", lambda *_a: failure):
            with self.assertRaises(script.ProvisionError) as shown:
                script.run("Essai", ["x"], show_error=True)
            with self.assertRaises(script.ProvisionError) as hidden:
                script.run("Essai", ["x"])
        self.assertIn("pass=•••", str(shown.exception))
        self.assertNotIn("pass=", str(hidden.exception))


if __name__ == "__main__":
    unittest.main()
