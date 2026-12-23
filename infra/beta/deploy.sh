#!/usr/bin/env bash
# Déploie le site sur l'instance de la bêta (ADR 0054). Depuis la racine du dépôt :
#   LUEUR_BETA_HOST=root@<adresse> LUEUR_BETA_SSH_KEY=<clé> bash infra/beta/deploy.sh
#
# 1. Construit l'image à partir du COMMIT, pas du dossier : rien de local
#    (fichier oublié, modification non relue) ne peut partir en production.
# 2. Transfère l'image et les fichiers de l'instance par SSH, sans registre.
# 3. Active la version sur l'instance ; retour automatique à la précédente si
#    elle ne répond pas (instance/activate.sh).
#
# Aucun secret ne passe par ce poste : l'instance les lit elle-même. Ne déploie
# ni les migrations ni les Edge Functions, qui ont leur propre procédure.
set -euo pipefail

HOST="${LUEUR_BETA_HOST:?LUEUR_BETA_HOST manquant (root@adresse)}"
SSH_KEY="${LUEUR_BETA_SSH_KEY:?LUEUR_BETA_SSH_KEY manquant (chemin de la clé)}"
# StrictHostKeyChecking=yes : l'empreinte de l'instance est vérifiée à la main
# une fois (README), jamais acceptée d'office.
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=yes "$HOST")

git fetch --quiet origin main
# Lu UNE fois : tout ce qui part vient de ce commit, même si le dossier change de
# branche pendant la construction.
COMMIT="$(git rev-parse --verify 'HEAD^{commit}')"
TAG="${COMMIT:0:12}"
# --first-parent : un état successif de main, pas un commit intermédiaire d'une PR.
# Liste gardée en variable : avec pipefail, `grep -q` ferait échouer git.
main_commits="$(git rev-list --first-parent origin/main)"
if ! grep -qx "$COMMIT" <<<"$main_commits"; then
  echo 'ERREUR : ce commit n’est pas un état de main (relu et vérifié par la CI).' >&2
  exit 1
fi

echo "==> Image lueur-web:${TAG}"
git archive "$COMMIT" | docker build --platform linux/amd64 -f apps/web/Dockerfile -t "lueur-web:${TAG}" -
# --no-cache : les derniers correctifs d'Alpine pour Python.
git archive "$COMMIT:infra/beta/backup" |
  docker build --no-cache --platform linux/amd64 -t "lueur-backup:${TAG}" -

echo '==> Transfert'
docker save "lueur-web:${TAG}" "lueur-backup:${TAG}" | gzip -1 | "${SSH[@]}" 'gunzip | docker load'
# Déposé à côté puis renommé : une version présente dans releases/ est complète.
# Déjà là : même commit, donc même contenu, on garde ses réglages enregistrés.
git archive "$COMMIT:infra/beta/instance" |
  "${SSH[@]}" "set -e
    install -d -m 700 /opt/lueur /opt/lueur/releases
    d=\$(mktemp -d /opt/lueur/incoming.XXXXXX)
    trap 'rm -rf -- \"\$d\"' EXIT
    tar -C \"\$d\" --no-same-owner -xf - --exclude=test
    printf 'LUEUR_IMAGE_TAG=%s\n' '${TAG}' > \"\$d/image.conf\"
    [ -d /opt/lueur/releases/${TAG} ] || mv -T \"\$d\" /opt/lueur/releases/${TAG}"

echo '==> Activation'
"${SSH[@]}" "bash /opt/lueur/releases/${TAG}/activate.sh ${TAG}"
