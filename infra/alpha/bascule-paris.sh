#!/usr/bin/env bash
# Bascule de l'alpha vers le projet Supabase de Paris
# (docs/deploiement/migration-region-paris.md, étapes 3 à 8).
#
# À lancer par Thibaut, depuis la racine du dépôt, dans SON terminal :
#   bash infra/alpha/bascule-paris.sh <NEW_REF>
#
# Les secrets (chaînes de connexion et clés) sont saisis sans écho au début,
# gardés en mémoire du shell seulement, jamais affichés ni écrits sur disque ;
# psql les reçoit par l'environnement du conteneur.
#
# Garde-fous :
# - tout est vérifié AVANT de couper le site (connexions, nouveau projet vide) ;
# - chaque étape s'arrête à la première erreur ;
# - si une étape échoue avant la bascule, le site redémarre sur l'ancien
#   projet (les sessions y ont été purgées : chacun se reconnecte) ;
# - le fichier de données est effacé dans tous les cas.
set -euo pipefail

NEW_REF="${1:?Usage : bash infra/alpha/bascule-paris.sh <NEW_REF>}"
OLD_REF="cpowolxrornuarvladli"
HOST="root@78.232.60.241"
SSH=(ssh -i "$HOME/.ssh/scaleway_dev" -o BatchMode=yes "$HOST")
WORK="$HOME/lueur-migration"
SWITCHED=0
SITE_STOPPED=0

step() { printf '\n==> %s\n' "$1"; }

# psql par l'environnement du conteneur : la chaîne n'apparaît pas dans la
# ligne de commande (relecture de sécurité, N2).
psql_on() {
  local url="$1"
  shift
  PGURL="$url" docker run --rm -i -e PGURL postgres:17 sh -c 'psql "$PGURL" -v ON_ERROR_STOP=1 "$@"' psql "$@"
}

cleanup() {
  if [[ -f "$WORK/data.sql" ]]; then
    shred -u "$WORK/data.sql" || rm -f "$WORK/data.sql"
  fi
}

on_error() {
  local code=$?
  printf '\n!! Échec (code %s).\n' "$code" >&2
  if [[ "$SITE_STOPPED" == 1 && "$SWITCHED" == 0 ]]; then
    echo "!! Redémarrage du site sur l'ANCIEN projet (rien n'a été basculé)." >&2
    "${SSH[@]}" "docker start lueur-alpha-web-1 >/dev/null && systemctl start lueur-dispatch.timer lueur-maintenance.timer" ||
      echo "!! Redémarrage impossible : voir « Retour arrière » dans la procédure." >&2
  fi
  cleanup
  exit "$code"
}
trap on_error ERR
trap cleanup EXIT

step "Secrets (saisis sans écho, jamais affichés)"
read -rsp "Chaîne de connexion de l'ANCIEN projet (Session pooler, mot de passe compris) : " OLD_DB_URL && echo
read -rsp "Chaîne de connexion du NOUVEAU projet (Session pooler, mot de passe compris) : " NEW_DB_URL && echo
read -rsp "Clé service_role de l'ANCIEN projet : " LUEUR_SOURCE_SERVICE_ROLE_KEY && echo
read -rsp "Clé service_role du NOUVEAU projet : " LUEUR_TARGET_SERVICE_ROLE_KEY && echo
read -rsp "Clé anon du NOUVEAU projet : " NEW_ANON_KEY && echo
export LUEUR_SOURCE_SERVICE_ROLE_KEY LUEUR_TARGET_SERVICE_ROLE_KEY
export LUEUR_SOURCE_SUPABASE_URL="https://${OLD_REF}.supabase.co"
export LUEUR_TARGET_SUPABASE_URL="https://${NEW_REF}.supabase.co"

step "Vérifications avant coupure"
[[ "$(psql_on "$OLD_DB_URL" -tAc 'select 1')" == 1 ]] || { echo "Ancien projet injoignable."; exit 1; }
users=$(psql_on "$NEW_DB_URL" -tAc 'select count(*) from auth.users')
[[ "$users" == 0 ]] || { echo "Le nouveau projet contient déjà ${users} compte(s) : arrêt."; exit 1; }
migrations=$(psql_on "$NEW_DB_URL" -tAc 'select count(*) from supabase_migrations.schema_migrations')
echo "Nouveau projet vide, ${migrations} migration(s) appliquée(s)."
TAG=$("${SSH[@]}" "docker inspect -f '{{.Config.Image}}' lueur-alpha-web-1" | sed 's/^lueur-web://')
echo "Image en service : ${TAG}"
mkdir -p "$WORK"
chmod 700 "$WORK"

step "3. Coupure du site, purge des sessions de l'ancien projet"
"${SSH[@]}" "systemctl stop lueur-dispatch.timer lueur-maintenance.timer && docker stop lueur-alpha-web-1 >/dev/null"
SITE_STOPPED=1
psql_on "$OLD_DB_URL" -c 'delete from auth.sessions'

step "4. Export des données de l'ancien projet"
EXCLUDED=()
for t in custom_oauth_providers oauth_authorizations oauth_client_states oauth_clients \
  oauth_consents saml_providers saml_relay_states scim_tokens scim_users sso_domains \
  sso_providers webauthn_challenges webauthn_credentials \
  refresh_tokens one_time_tokens flow_state mfa_challenges; do EXCLUDED+=(-x "auth.$t"); done
pnpm exec supabase db dump --db-url "$OLD_DB_URL" --data-only --use-copy \
  -x storage.buckets -x storage.buckets_vectors -x storage.vector_indexes "${EXCLUDED[@]}" \
  -f "$WORK/data.sql" > /dev/null

step "5. Restauration dans le nouveau projet"
PGURL="$NEW_DB_URL" MSYS_NO_PATHCONV=1 docker run --rm -e PGURL \
  -v "$(cygpath -w "$WORK" 2>/dev/null || echo "$WORK"):/m" postgres:17 \
  sh -c 'psql "$PGURL" --single-transaction -v ON_ERROR_STOP=1 -q -c "SET session_replication_role = replica" -f /m/data.sql' > /dev/null
psql_on "$NEW_DB_URL" -c 'delete from auth.sessions'
psql_on "$OLD_DB_URL" -tA -f - < supabase/snippets/migration-region-comptages.sql > "$WORK/comptages-ancien.txt"
psql_on "$NEW_DB_URL" -tA -f - < supabase/snippets/migration-region-comptages.sql > "$WORK/comptages-nouveau.txt"
# Tables communes : mêmes nombres. Tables apparues par des migrations que
# l'ancien projet n'avait pas (passkeys) : vides.
awk -F'|' 'NR == FNR { old[$1] = $2; next }
  ($1 in old) && old[$1] != $2 { print "Écart : " $1; bad = 1 }
  !($1 in old) && $2 != 0 { print "Table nouvelle non vide : " $1; bad = 1 }
  END { exit bad }' "$WORK/comptages-ancien.txt" "$WORK/comptages-nouveau.txt"
echo "Comptages identiques ($(wc -l < "$WORK/comptages-ancien.txt") tables communes)."
orphans=$(psql_on "$NEW_DB_URL" -tA -f - < supabase/snippets/migration-region-orphelins.sql | grep -vc '|0$' || true)
[[ "$orphans" == 0 ]] || { echo "${orphans} clé(s) étrangère(s) avec des orphelins."; false; }
echo "Aucune référence orpheline."

step "6. Copie et vérification des fichiers chiffrés"
node supabase/scripts/copy-storage.mjs copy
node supabase/scripts/copy-storage.mjs verify
bad=$(psql_on "$NEW_DB_URL" -tA -f - < supabase/snippets/migration-region-fichiers.sql)
[[ "$bad" == 0 ]] || { echo "${bad} photo(s) sans fichier conforme."; false; }
echo "Toutes les photos ont leur fichier."

step "7. Rebranchement du site sur Paris"
printf '%s\n%s\n%s\n' "https://${NEW_REF}.supabase.co" "$NEW_ANON_KEY" "$LUEUR_TARGET_SERVICE_ROLE_KEY" |
  "${SSH[@]}" "python3 /opt/lueur/set_conf.py SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY"
"${SSH[@]}" "cd /opt/lueur && LUEUR_IMAGE_TAG='${TAG}' docker compose -f compose.yaml up -d --force-recreate >/dev/null && systemctl start lueur-dispatch.timer lueur-maintenance.timer"
SWITCHED=1

step "8. Vérifications"
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' https://lueur.photo/connexion || true)
  [[ "$code" == 200 ]] && break
  sleep 2
done
echo "https://lueur.photo/connexion : HTTP ${code}"
"${SSH[@]}" "systemctl is-active lueur-dispatch.timer lueur-maintenance.timer | tr '\n' ' '"
echo
unset OLD_DB_URL NEW_DB_URL LUEUR_SOURCE_SERVICE_ROLE_KEY LUEUR_TARGET_SERVICE_ROLE_KEY NEW_ANON_KEY
echo "Bascule terminée. Données de travail effacées. Connecte-toi sur https://lueur.photo."
