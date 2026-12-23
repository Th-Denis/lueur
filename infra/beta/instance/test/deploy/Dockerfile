# Instance jetable pour test/deploy.sh : Ubuntu 24.04 comme la vraie (tofu/
# instance.tf), avec systemd et Docker. Jamais publiée, jamais en production.
FROM ubuntu:24.04
RUN apt-get update -qq \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    systemd systemd-sysv dbus docker.io docker-compose-v2 python3 curl jq openssl ca-certificates iptables \
  && rm -rf /var/lib/apt/lists/* \
  # Sans réseau géré par systemd dans un conteneur, cette attente n'aboutirait pas.
  && systemctl mask systemd-networkd-wait-online.service systemd-resolved.service
COPY fake-api.py run.sh /srv/test/
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
