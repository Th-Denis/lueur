#!/usr/bin/env bash
# Installe les alertes (alerts.yaml) dans Cockpit, depuis un poste d'administration.
#   LUEUR_COCKPIT_LOGS_URL=<sortie cockpit_logs_url> bash infra/beta/cockpit/apply.sh
#
# Demande la clé secrète d'une clé d'API temporaire (droit ObservabilityFullAccess
# sur le projet de la bêta) : ni affichée, ni passée en argument. Le fournisseur
# OpenTofu de Scaleway ne sait pas créer ces règles.
set -euo pipefail
cd "$(dirname "$0")"

URL="${LUEUR_COCKPIT_LOGS_URL:?LUEUR_COCKPIT_LOGS_URL manquant}"
[[ "$URL" =~ ^https://[a-z0-9.-]+\.scw\.cloud$ ]] || { echo 'ERREUR : adresse inattendue.' >&2; exit 1; }
read -rsp 'Clé secrète Scaleway : ' key
echo
[[ "$key" =~ ^[0-9a-f-]{36}$ ]] || { echo 'ERREUR : une clé secrète (UUID) est attendue.' >&2; exit 1; }

# La clé passe par l'entrée standard de curl.
call() {
  printf 'header = "X-Auth-Token: %s"\n' "$key" |
    curl --config - --fail --silent --show-error --max-time 20 "$@" "$URL/loki/api/v1/rules/lueur"
}
call -X POST -H 'Content-Type: application/yaml' --data-binary @alerts.yaml -o /dev/null
echo 'Alertes installées :'
call | grep -E 'alert:'
