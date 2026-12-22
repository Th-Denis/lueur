#!/usr/bin/env bash
# =============================================================================
# Déploiement de l'alpha sur l'instance partagée « dev » (ADR 0025).
#
# À lancer depuis la racine du dépôt, avec la clé SSH de l'instance :
#   bash infra/alpha/deploy.sh
#
# 1. Construit l'image du site et la transfère par SSH (aucun registre).
# 2. Installe dans /opt/lueur le compose, les unités systemd et le bloc Caddy.
# 3. Au premier passage, crée /opt/lueur/runtime.conf depuis le modèle et y
#    génère SUR LE SERVEUR les secrets du site (ils ne transitent jamais
#    par ce poste ni par la sortie du script). Le secret d'appel de l'Edge
#    Function de révélation (ADR 0052) est AJOUTÉ à un runtime.conf existant
#    s'il y manque, sans toucher aux autres lignes.
#
# Ordre de déploiement du secret de révélation (ADR 0052, D3) :
#   1) ce script (le site envoie l'en-tête ; sans effet tant que la fonction
#      ne l'exige pas) ;
#   2) même valeur dans les secrets de la fonction :
#      `supabase secrets set LUEUR_REVEAL_CALLER_SECRET` sur le projet
#      (consigne affichée par le script, SANS la valeur) ;
#   3) déploiement de la nouvelle version de la fonction reveal-item.
#   Dans un autre ordre : révélation en panne pour tous (secret refusé, ou
#   fonction qui ne démarre pas) jusqu'à l'étape manquante, jamais de fuite.
# 4. Démarre le site et les minuteries seulement si runtime.conf est complet
#    (plus aucune valeur REMPLACER) ; sinon s'arrête en le disant.
#
# Rien d'autre sur l'instance n'est modifié : le Caddyfile reçoit seulement le
# bloc délimité par les marqueurs « lueur-alpha », validé avant rechargement.
# =============================================================================
set -euo pipefail

HOST="${LUEUR_ALPHA_HOST:-root@78.232.60.241}"
SSH_KEY="${LUEUR_ALPHA_SSH_KEY:-$HOME/.ssh/scaleway_dev}"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes "$HOST")
HERE="infra/alpha"

TAG="$(git rev-parse --short HEAD)"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  TAG="${TAG}-dirty"
fi

echo "==> Image lueur-web:${TAG}"
docker build -f apps/web/Dockerfile -t "lueur-web:${TAG}" .

echo "==> Transfert de l'image"
docker save "lueur-web:${TAG}" | gzip -1 | "${SSH[@]}" 'gunzip | docker load'

echo "==> Fichiers d'installation"
"${SSH[@]}" 'install -d -m 700 /opt/lueur'
tar -C "$HERE" -cf - compose.yaml runtime.conf.example Caddyfile.lueur \
  lueur-internal@.service lueur-dispatch.timer lueur-maintenance.timer |
  "${SSH[@]}" 'tar -C /opt/lueur --no-same-owner -xf -'

echo "==> Installation sur l'instance"
"${SSH[@]}" "LUEUR_IMAGE_TAG='${TAG}' bash -s" <<'REMOTE'
set -euo pipefail
cd /opt/lueur
umask 077

# Configuration et secrets : créés une seule fois, sur le serveur.
if [[ ! -f runtime.conf ]]; then
  server_secret="$(openssl rand -base64 32)"
  internal_secret="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
  sed -e "s|^LUEUR_SERVER_SECRET=.*|LUEUR_SERVER_SECRET=${server_secret}|" \
      -e "s|^LUEUR_NOTIFICATION_DISPATCH_SECRET=.*|LUEUR_NOTIFICATION_DISPATCH_SECRET=${internal_secret}|" \
      runtime.conf.example > runtime.conf
  printf 'Authorization: Bearer %s\n' "$internal_secret" > internal-header
  unset server_secret internal_secret
  echo "runtime.conf créé (secrets du site générés sur le serveur)."
fi
chmod 600 runtime.conf internal-header

# Secret d'appel de l'Edge Function de révélation (ADR 0052) : runtime.conf
# n'est créé qu'une fois, la ligne est donc ajoutée (ou complétée si elle
# vaut encore GENERE_PAR_DEPLOY) dans un fichier existant, sans réécrire les
# autres valeurs. base64url de 43 caractères (256 bits), sans caractère que
# l'en-tête HTTP ou `supabase secrets set` interpréterait.
if ! grep -Eq '^LUEUR_REVEAL_CALLER_SECRET=[A-Za-z0-9_-]{32,}$' runtime.conf; then
  reveal_secret="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
  # Ligne supprimée puis réécrite par printf (commande interne de bash) : la
  # valeur n'apparaît jamais dans les arguments d'un processus.
  sed -i '/^LUEUR_REVEAL_CALLER_SECRET=/d' runtime.conf
  printf '\nLUEUR_REVEAL_CALLER_SECRET=%s\n' "$reveal_secret" >> runtime.conf
  unset reveal_secret
  # Consigne SANS la valeur (règle 5) : elle reste sur le serveur.
  cat <<'CONSIGNE'
ACTION REQUISE (ADR 0052) : LUEUR_REVEAL_CALLER_SECRET vient d'être généré
(toute valeur précédente est remplacée) dans /opt/lueur/runtime.conf. Copie la MÊME valeur dans les secrets de
l'Edge Function, sans l'afficher, depuis ton poste :
  f="$(mktemp)"
  ssh -i <clé> <instance> "grep '^LUEUR_REVEAL_CALLER_SECRET=' /opt/lueur/runtime.conf" > "$f"
  grep -Eq '^LUEUR_REVEAL_CALLER_SECRET=[A-Za-z0-9_-]{32,}$' "$f" && pnpm exec supabase secrets set --env-file "$f" --remote=<ref> || echo 'ÉCHEC : rien de valable à envoyer, ou envoi refusé'
  rm -f "$f"
(ne lance jamais `secrets set` sans ce contrôle : la CLI enverrait la valeur
de développement de supabase/config.jsonc, que la fonction refuse)
puis déploie la fonction : pnpm exec supabase functions deploy reveal-item --remote=<ref>
Tant que ces deux étapes ne sont pas faites, l'ancienne fonction ignore
l'en-tête (aucun changement) ; une nouvelle fonction sans le secret ne
démarre pas.
CONSIGNE
fi

# Unités systemd des tâches planifiées.
install -m 644 lueur-internal@.service lueur-dispatch.timer lueur-maintenance.timer /etc/systemd/system/
systemctl daemon-reload

# Bloc Caddy, remplacé entre ses marqueurs, validé avant rechargement.
caddyfile=/etc/caddy/Caddyfile
cp "$caddyfile" "${caddyfile}.avant-lueur"
python3 - "$caddyfile" <<'PY'
import sys
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
start, end = '# >>> lueur-alpha\n', '# <<< lueur-alpha\n'
block = start + open('/opt/lueur/Caddyfile.lueur', encoding='utf-8').read() + end
if start in text:
    text = text[: text.index(start)] + block + text[text.index(end) + len(end):]
else:
    text = text.rstrip('\n') + '\n\n' + block
open(path, 'w', encoding='utf-8').write(text)
PY
if caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1; then
  systemctl reload caddy
else
  cp "${caddyfile}.avant-lueur" "$caddyfile"
  echo "ERREUR : Caddyfile invalide, ancienne version rétablie." >&2
  exit 1
fi

# Démarrage seulement si la configuration est complète.
if grep -q 'REMPLACER' runtime.conf; then
  echo "EN ATTENTE : complète /opt/lueur/runtime.conf (valeurs REMPLACER), puis relance le script."
  exit 0
fi
export LUEUR_IMAGE_TAG
docker compose -f compose.yaml up -d --remove-orphans
systemctl enable --now lueur-dispatch.timer lueur-maintenance.timer
# Images plus anciennes du site : gardées les deux dernières.
docker image ls lueur-web --format '{{.Tag}}' | tail -n +3 | xargs -r -I{} docker image rm "lueur-web:{}" >/dev/null || true
echo "Site démarré (image ${LUEUR_IMAGE_TAG})."
REMOTE
