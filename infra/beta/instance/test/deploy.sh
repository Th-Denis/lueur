#!/usr/bin/env bash
# Essai du déploiement de la bêta (activate.sh, fetch-secrets.py, systemd) sur
# une instance jetable : un conteneur Ubuntu 24.04 avec son propre Docker.
# Ni Scaleway ni Supabase ; Docker requis. À lancer : bash test/deploy.sh
#
# Remplacés : Secret Manager (test/deploy/fake-api.py), le site (server.js) et
# l'autorité des certificats. Tout le reste est le code de production.
set -euo pipefail
cd "$(dirname "$0")/.."
# Git Bash réécrirait les chemins du conteneur.
export MSYS_NO_PATHCONV=1

NAME=lueur-beta-deploy-test
NODE_IMAGE="$(sed -nE 's/^ARG NODE_IMAGE=//p' ../../../apps/web/Dockerfile)"
# KEEP=1 garde l'instance jetable, pour chercher la cause d'un échec.
trap '[[ -n "${KEEP:-}" ]] || docker rm -f -v "$NAME" >/dev/null 2>&1' EXIT

docker build -q -t "$NAME" test/deploy >/dev/null
docker rm -f -v "$NAME" >/dev/null 2>&1 || true
# --privileged : un Docker dans Docker l'exige. Conteneur de test, sans port
# publié ni dossier du poste. /run en mémoire, comme sur l'instance.
docker run -d --name "$NAME" --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp \
  -v /var/lib/docker -v /var/lib/containerd "$NAME" >/dev/null
# systemd le fait au démarrage d'une vraie machine, pas dans un conteneur : sans
# cela, un service ne voit pas les secrets que LoadCredential lui remet.
docker exec "$NAME" mount --make-rshared /

# Trois versions du faux site, sur la vraie image de base.
for version in a broken c; do
  docker build -q -t "lueur-web:$version" -f - test/deploy >/dev/null <<DOCKER &
FROM ${NODE_IMAGE}
WORKDIR /app
COPY server.js apps/web/server.js
ENV VERSION=${version} BROKEN=$([[ "$version" == broken ]] && echo 1 || echo 0)
USER node
DOCKER
done
docker build -q -t lueur-backup:c -f - test/deploy >/dev/null <<DOCKER &
FROM ${NODE_IMAGE}
RUN install -d -o 70 -g 70 /work
RUN printf '#!/bin/sh\ngrep -q sslrootcert /run/lueur/backup.json && echo journal-copie\n' > /usr/local/bin/audit_export.py && chmod 755 /usr/local/bin/audit_export.py
USER 70
CMD ["sh", "-c", "grep -q sslrootcert /run/lueur/backup.json && cat /run/lueur/supabase-ca.crt > /work/ca && touch /tmp/x && echo sauvegarde-lancee"]
DOCKER
wait
for _ in $(seq 1 60); do docker exec "$NAME" docker info >/dev/null 2>&1 && break; sleep 1; done
docker save lueur-web:a lueur-web:broken lueur-web:c lueur-backup:c | docker exec -i "$NAME" docker load >/dev/null
docker image rm lueur-web:a lueur-web:broken lueur-web:c lueur-backup:c >/dev/null

for version in a broken c; do
  tar --exclude=test -cf - . | docker exec -i "$NAME" sh -c "
    set -e
    d=/srv/transfer/$version; mkdir -p \$d
    tar -C \$d --no-same-owner -xf -
    echo LUEUR_IMAGE_TAG=$version > \$d/image.conf
    sed -i 's|^API = .*|API = \"http://127.0.0.1:9999\"|' \$d/fetch-secrets.py
    sed -i 's|^    \"LUEUR_COCKPIT_LOGS_URL\": .*|    \"LUEUR_COCKPIT_LOGS_URL\": r\"http://127.0.0.1:9999\",|' \$d/fetch-secrets.py
    sed -i '0,/^{\$/s//{\n\tlocal_certs/' \$d/Caddyfile
    [ $version != broken ] || sed -i 's/^OPTIONAL_SETTINGS = {/&\"LUEUR_NEW\": \"1\",/' \$d/fetch-secrets.py
    grep -q local_certs \$d/Caddyfile"
done

status=0
docker exec "$NAME" bash /srv/test/run.sh before || status=1
docker restart "$NAME" >/dev/null
# Attend l'état réel de l'unité : le journal ne distingue pas les démarrages d'un
# conteneur. Si elle n'y arrive jamais, run.sh le signale.
for _ in $(seq 1 60); do
  state="$(docker exec "$NAME" systemctl is-active lueur-secrets 2>/dev/null || true)"
  [[ "$state" == activating ]] && break
  sleep 0.5
done
docker exec "$NAME" bash /srv/test/run.sh after || status=1
if [[ $status != 0 ]]; then
  docker exec "$NAME" tail -40 /srv/activate.log
  docker exec "$NAME" journalctl --no-pager -o cat -n 40 -u lueur-secrets -u lueur-site
  exit 1
fi
echo 'Tous les contrôles passent.'
