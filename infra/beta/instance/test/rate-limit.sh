#!/usr/bin/env bash
# Test de la chaîne Caddy → HAProxy (ADR 0054, D2), sans le vrai site ni
# Scaleway. À lancer depuis infra/beta/instance : bash test/rate-limit.sh
#
# Vérifie : 300 requêtes passent puis 429 vide ; un X-Forwarded-For choisi par
# le client ne change pas son compteur ; fichiers statiques comptés à part, sans
# détournement par « .. » ; une autre adresse et une autre /64 ne sont pas
# touchées, la même /64 oui ; requête sans adresse refusée ; routes internes et
# TRACE bloqués ; API refusée en clair ; requêtes lentes simultanées bornées par adresse ; grands corps
# réservés à l'envoi de fichiers ; ni adresse demandée ni IP dans les journaux.
set -euo pipefail
cd "$(dirname "$0")/.."

export LUEUR_SITE_HOST=':80' LUEUR_IMAGE_TAG=test
COMPOSE=(docker compose -p lueur-beta-test -f compose.yaml -f test/compose.test.yaml)
SITE=http://127.0.0.1:18080
# Conteneurs de CE test seulement (nom de projet propre au test).
trap '"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1' EXIT

failures=0
check() { # check <description> <attendu> <obtenu>
  if [[ "$2" == "$3" ]]; then echo "OK    $1"; else
    echo "ÉCHEC $1 : attendu « $2 », obtenu « $3 »"
    failures=$((failures + 1))
  fi
}
code() { curl -s -o /dev/null -w '%{http_code}' --path-as-is "$@"; }
# burst <nombre> <url> [options] : codes distincts et leur nombre, une seule
# connexion réutilisée pour aller vite.
burst() {
  local n="$1" url="$2"
  shift 2
  curl -s -o /dev/null -w '%{http_code}\n' --path-as-is "$@" "${url}?n=[1-${n}]" | sort | uniq -c | awk '{printf "%s%s=%s", s, $2, $1; s=" "}'
}
# Appels directs à HAProxy depuis le réseau de Caddy : permet de simuler
# d'autres adresses, ce qu'aucun client réel ne peut faire.
inside() { "${COMPOSE[@]}" exec -T caddy sh -c "$1"; }
direct() { # direct <nombre> <X-Forwarded-For> : dernier code obtenu
  inside "i=0; while [ \$i -lt $1 ]; do r=\$(wget -S -q -O /dev/null --header 'X-Forwarded-For: $2' http://haproxy:8081/ 2>&1 | awk '/HTTP\\//{print \$2; exit}'); i=\$((i+1)); done; echo \$r"
}

"${COMPOSE[@]}" up -d --wait --quiet-pull 2>&1 | tail -3
for _ in $(seq 1 30); do [[ "$(code "$SITE/")" == 200 ]] && break; sleep 0.5; done
# Compteurs remis à zéro : les essais de démarrage ne doivent pas compter.
"${COMPOSE[@]}" restart haproxy >/dev/null 2>&1
"${COMPOSE[@]}" up -d --wait >/dev/null 2>&1

check 'routes internes invisibles' 404 "$(code -X POST "$SITE/api/internal/maintenance")"
check 'TRACE refusé' 405 "$(code -X TRACE "$SITE/")"
check 'HTTP en clair : API refusée' 403 "$(code -H 'Host: clair.test' "$SITE/api/item-reveal/x/photo")"
check 'HTTP en clair : page renvoyée en HTTPS' '301 https://clair.test/espace?a=1' "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H 'Host: clair.test' "$SITE/espace?a=1")"
check 'statiques : 400 requêtes passent' '200=400' "$(burst 400 "$SITE/_next/static/chunks/a.js")"
check 'adresse forgée remplacée par Caddy' no "$(curl -s -H 'X-Forwarded-For: 198.51.100.9' "$SITE/" | grep -q 198.51.100.9 && echo yes || echo no)"
# Déjà 1 requête comptée ci-dessus : il en reste 299.
check 'corps de 3 Mo refusé hors envoi de fichiers' 413 "$(head -c 3000000 /dev/zero | code --data-binary @- "$SITE/api/x")"
check 'corps de 3 Mo refusé : casse détournée' 413 "$(head -c 3000000 /dev/zero | code --data-binary @- "$SITE/API/item-media/a/1/photo")"
check 'corps de 3 Mo refusé : adresse encodée' 413 "$(head -c 3000000 /dev/zero | code --data-binary @- "$SITE/api/item%2dmedia/a/1/photo")"
check 'corps de 3 Mo accepté pour un fichier' 200 "$(head -c 3000000 /dev/zero | code --data-binary @- "$SITE/api/item-media/a/1/photo")"
"${COMPOSE[@]}" restart haproxy >/dev/null 2>&1
"${COMPOSE[@]}" up -d --wait >/dev/null 2>&1
curl -s -o /dev/null "$SITE/"
check 'site : 300 requêtes passent, la suite est refusée' '200=299 429=11' "$(burst 310 "$SITE/")"
check 'adresse forgée : toujours bloqué' 429 "$(code -H 'X-Forwarded-For: 198.51.100.10' "$SITE/")"
check 'faux statique avec .. : toujours bloqué' 429 "$(code "$SITE/_next/static/../../api/x")"
check 'faux statique encodé : toujours bloqué' 429 "$(code "$SITE/_next/static/%2e%2e/%2e%2e/api/x")"
check 'corps du 429 vide' '' "$(curl -s "$SITE/")"
check 'statiques : toujours servis' 200 "$(code "$SITE/_next/static/chunks/a.js")"
check 'autre adresse IPv4 non touchée' 200 "$(direct 1 203.0.113.5)"
check 'IPv6 : 301e requête refusée' 429 "$(direct 301 2001:db8:1:2::1)"
check 'IPv6 : même /64 refusée' 429 "$(direct 1 2001:db8:1:2:ffff::9)"
check 'IPv6 : autre /64 non touchée' 200 "$(direct 1 2001:db8:1:3::1)"
check 'sans adresse : refus' 400 "$(inside "wget -S -q -O /dev/null http://haproxy:8081/ 2>&1 | awk '/HTTP\\//{print \$2; exit}'")"
check 'sonde non publiée' 429 "$(code "$SITE/__haproxy_health")"
# Une requête statique déjà comptée depuis le redémarrage de HAProxy.
check 'statiques : limite à 1 500' '200=1499 429=2' "$(burst 1501 "$SITE/_next/static/chunks/b.js")"

# 50 requêtes dont le corps n'arrive jamais, depuis une adresse simulée.
slow='for i in $(seq 1 50); do (printf "POST /api/x HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.80\r\nContent-Length: 1000\r\n\r\nx"; sleep 12) | nc haproxy 8081 >/dev/null 2>&1 & done; sleep 3'
inside "$slow; for ip in 203.0.113.80 203.0.113.81; do wget -S -q -O /dev/null --header \"X-Forwarded-For: \$ip\" http://haproxy:8081/ 2>&1 | awk '/HTTP\\//{print \$2; exit}'; done" > /tmp/lueur-slow.$$ || true
check 'requêtes lentes : la 51e est refusée, une autre adresse passe' '429 200' "$(tr -d '\r' < /tmp/lueur-slow.$$ | xargs)"
rm -f /tmp/lueur-slow.$$

# HAProxy arrêté : Caddy écrit une erreur, qui ne doit rien révéler.
"${COMPOSE[@]}" stop haproxy >/dev/null 2>&1
check 'HAProxy arrêté : 502' 502 "$(code "$SITE/auth/callback?code=TEMOIN-SECRET")"
logs="$("${COMPOSE[@]}" logs --no-log-prefix caddy 2>&1)"
check 'erreur journalisée' yes "$(grep -q '"status":502' <<<"$logs" && echo yes || echo no)"
check 'journal sans adresse demandée ni IP' no "$(grep -Eq 'TEMOIN-SECRET|"(remote|client)_ip"' <<<"$logs" && echo yes || echo no)"

[[ "$failures" == 0 ]] && echo 'Tous les contrôles passent.' || { echo "$failures contrôle(s) en échec."; exit 1; }
