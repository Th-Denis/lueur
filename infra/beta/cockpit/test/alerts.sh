#!/usr/bin/env bash
# Essai des alertes (alerts.yaml) sur un vrai Loki, le moteur des journaux de
# Cockpit, avec le vrai format d'envoi de watch.py. Docker requis, une minute.
#   bash infra/beta/cockpit/test/alerts.sh
#
# Non couvert : l'installation des règles (apply.sh) et l'email, propres à Cockpit.
set -euo pipefail
cd "$(dirname "$0")/../.."
export MSYS_NO_PATHCONV=1

LOKI=grafana/loki@sha256:4c86f2ad5003304c8da84d29da2279b04eb999d716f8089c88e4fa4a44b0781e
PYTHON=python@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193
NAME=lueur-alerts-test
cleanup() { docker rm -f -v "$NAME" "$NAME-client" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

failures=0
check() { # check <description> <attendu> <obtenu>
  if [[ "$2" == "$3" ]]; then echo "OK    $1"; else
    echo "ÉCHEC $1 : attendu « $2 », obtenu « $3 »"
    failures=$((failures + 1))
  fi
}

# Mêmes règles, évaluées chaque seconde au lieu de chaque minute.
docker create --name "$NAME" "$LOKI" -config.file=/etc/loki/test.yaml >/dev/null
work="$(mktemp -d)"
mkdir -p "$work/rules/fake"
{ echo 'groups:'; sed -e 's/^interval: .*/interval: 1s/' -e '/^#/d' -e 's/^/    /' -e '1,/name:/s/^    name:/  - name:/' cockpit/alerts.yaml; } >"$work/rules/fake/alerts.yaml"
cat >"$work/test.yaml" <<'YAML'
auth_enabled: false
server: { http_listen_port: 3100, log_level: error }
common:
  path_prefix: /tmp/loki
  replication_factor: 1
  ring: { kvstore: { store: inmemory } }
  storage: { filesystem: { chunks_directory: /tmp/loki/chunks, rules_directory: /tmp/loki/unused } }
schema_config:
  configs:
    - { from: 2024-01-01, store: tsdb, object_store: filesystem, schema: v13, index: { prefix: index_, period: 24h } }
ruler:
  storage: { type: local, local: { directory: /rules } }
  rule_path: /tmp/loki/rules
  evaluation_interval: 1s
analytics: { reporting_enabled: false }
YAML
tar -C "$work" -cf - test.yaml | docker cp -q - "$NAME:/etc/loki"
tar -C "$work" -cf - rules | docker cp -q - "$NAME:/"
rm -rf -- "$work"
docker start "$NAME" >/dev/null

# Client : le vrai watch.py, dans le même réseau que Loki.
docker run -d --init --name "$NAME-client" --network "container:$NAME" "$PYTHON" sleep 600 >/dev/null
docker cp -q instance/watch.py "$NAME-client:/watch.py"
python() { docker exec -i "$NAME-client" python3 -B - "$@"; }
# send <source> <problème ou -> <texte> <nombre>
send() {
  python "$@" <<'PY'
import sys, time
sys.path.insert(0, "/")
import watch
source, problem, text, count = sys.argv[1:]
now = time.time_ns()
values = [[str(now + n), text] for n in range(int(count))]
watch.push({"url": "http://127.0.0.1:3100", "token": "x"},
           {(source, None if problem == "-" else problem): values})
PY
}
# expect <alertes> : attend cet état, puis le renvoie (ou le dernier vu).
expect() {
  python "$1" <<'PY'
import json, sys, time, urllib.request
for _ in range(20):
    try:
        with urllib.request.urlopen("http://127.0.0.1:3100/prometheus/api/v1/alerts", timeout=5) as answer:
            alerts = json.load(answer)["data"]["alerts"]
        seen = " ".join(sorted(
            a["labels"]["alertname"] + (":" + a["labels"]["problem"] if "problem" in a["labels"] else "")
            for a in alerts if a["state"] == "firing")) or "aucune"
    except (OSError, ValueError, KeyError):
        seen = "injoignable"
    if seen == sys.argv[1]:
        break
    time.sleep(1)
print(seen)
PY
}
# steady <alertes> : l'état ne change pas pendant cinq évaluations.
steady() { sleep 5; expect "$1"; }
for _ in $(seq 1 60); do
  docker exec "$NAME-client" wget -qO /dev/null http://127.0.0.1:3100/ready 2>/dev/null && break
  sleep 1
done

check 'aucun signe de vie' LueurSilence "$(expect LueurSilence)"
send watch - vivant 1
check 'signe de vie : silence levé' aucune "$(expect aucune)"
send watch backup backup 4
send web - '{"level":"error","event":"auth_provider_error"}' 10
send web - '{"level":"warn","event":"pwned_passwords_unavailable"}' 30
send watch 'texte libre' x 9
check 'sous les seuils, ou problème inconnu : rien' aucune "$(steady aucune)"
send watch backup backup 1
check 'problème durable : nommé' LueurProbleme:backup "$(expect LueurProbleme:backup)"
send web - '⨯ Error: essai' 1
check 'erreurs répétées du site' 'LueurErreurs LueurProbleme:backup' "$(expect 'LueurErreurs LueurProbleme:backup')"

if ((failures > 0)); then docker logs "$NAME" 2>&1 | tail -15; exit 1; fi
echo 'Tous les contrôles passent.'
