#!/usr/bin/env bash
# Test du plafond de connexions par adresse (ADR 0054, D2), posé devant Caddy
# par l'unité `lueur-connlimit` de tofu/cloud-init.yaml. Linux et root requis ;
# prévu pour la machine jetable de la CI : il modifie le pare-feu, puis le remet
# en état.
#
# La règle est LUE dans cloud-init.yaml : c'est celle de l'instance qui est
# testée, pas une copie. Le client vit dans un espace réseau séparé, pour passer
# par la chaîne DOCKER-USER comme un visiteur d'Internet.
set -euo pipefail
cd "$(dirname "$0")/.."

export LUEUR_SITE_HOST=':80' LUEUR_IMAGE_TAG=test LUEUR_TEST_BIND=0.0.0.0
COMPOSE=(docker compose -p lueur-beta-connlimit -f compose.yaml -f test/compose.test.yaml)
NS=lueur-client

rule="$(sed -nE 's/^ *Environment="RULE=(.*)"$/\1/p' ../tofu/cloud-init.yaml)"
[[ -n "$rule" ]] || { echo 'Règle introuvable dans cloud-init.yaml.'; exit 1; }
read -ra RULE <<<"$rule"

cleanup() {
  iptables -D DOCKER-USER "${RULE[@]}" 2>/dev/null || true
  ip netns del "$NS" 2>/dev/null || true
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

"${COMPOSE[@]}" up -d --wait --quiet-pull 2>&1 | tail -3
iptables -I DOCKER-USER "${RULE[@]}"

# Un visiteur avec deux adresses, relié à la machine par un câble virtuel.
ip netns add "$NS"
ip link add lueur-host type veth peer name lueur-peer netns "$NS"
ip addr add 10.213.0.1/24 dev lueur-host
ip link set lueur-host up
ip -n "$NS" addr add 10.213.0.2/24 dev lueur-peer
ip -n "$NS" addr add 10.213.0.3/24 dev lueur-peer
ip -n "$NS" link set lueur-peer up

ip netns exec "$NS" python3 - <<'PY'
import socket
import sys
import time

SITE = ("10.213.0.1", 18080)


def connect(source):
    """Ouvre une connexion depuis l'adresse donnée ; None si elle est refusée."""
    try:
        return socket.create_connection(SITE, timeout=3, source_address=(source, 0))
    except OSError:
        return None


opened = [connect("10.213.0.2") for _ in range(120)]
accepted = [s for s in opened if s]
other = connect("10.213.0.3")
print(f"120 connexions demandées : {len(accepted)} acceptées (attendu : 100)")
print(f"autre adresse : {'acceptée' if other else 'refusée'} (attendu : acceptée)")

# Une connexion fermée libère sa place : le blocage n'est pas définitif.
for s in accepted:
    s.close()
time.sleep(2)  # le temps que Caddy ferme de son côté
again = connect("10.213.0.2")
print(f"après fermeture : {'acceptée' if again else 'refusée'} (attendu : acceptée)")
sys.exit(0 if len(accepted) == 100 and other and again else 1)
PY
echo 'Tous les contrôles passent.'
