#!/usr/bin/env bash
# Contrôles exécutés DANS l'instance jetable de test/deploy.sh.
# run.sh before : jusqu'au redémarrage ; run.sh after : après redémarrage.
set -uo pipefail
failures=0
check() { # check <description> <attendu> <obtenu>
  if [[ "$2" == "$3" ]]; then echo "OK    $1"; else
    echo "ÉCHEC $1 : attendu « $2 », obtenu « $3 »"
    failures=$((failures + 1))
  fi
}
F=/srv/fake
SECRETS=(SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY LUEUR_SERVER_SECRET LUEUR_NOTIFICATION_DISPATCH_SECRET LUEUR_REVEAL_CALLER_SECRET LUEUR_SMTP_PASSWORD)
# Dépose la version, comme le fait deploy.sh.
deposit() {
  install -d -m 700 /opt/lueur /opt/lueur/releases
  [[ -d "/opt/lueur/releases/$1" ]] || cp -r "/srv/transfer/$1" /opt/lueur/releases/
}
# Dépose puis active : code de sortie.
activate() {
  deposit "$1"
  bash "/opt/lueur/releases/$1/activate.sh" "$@" >>/srv/activate.log 2>&1
  echo $?
}
version() { curl -ks --max-time 5 --resolve beta.test:443:127.0.0.1 https://beta.test/; }
api() { systemd-run --quiet --unit=fake-api python3 /srv/test/fake-api.py; sleep 1; }
random() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '='; }
# leaks <commande…> : nombre de secrets retrouvés dans une sortie.
leaks() {
  local output n=0 name
  output="$("$@" 2>&1)"
  for name in "${SECRETS[@]}" LUEUR_BACKUP_DB_PASSWORD LUEUR_BACKUP_S3_SECRET_KEY LUEUR_COCKPIT_TOKEN token; do
    grep -qF -- "$(cat "$F/$name")" <<<"$output" && n=$((n + 1))
  done
  echo "$n"
}
# Un passage de la surveillance : problèmes signalés, triés, ou « muet ».
watch() {
  rm -f "$F/pushed.jsonl"
  systemctl start lueur-watch 2>/dev/null
  pushed 'jq -r ".streams[].stream | select(.source == \"watch\") | .problem // \"vivant\""' | sort | xargs
}
pushed() { [[ -s "$F/pushed.jsonl" ]] && sh -c "$1" <"$F/pushed.jsonl" || echo muet; }
finish() { [[ $failures == 0 ]] && echo 'Contrôles passés.'; exit "$((failures > 0))"; }

if [[ "$1" == before ]]; then
  mkdir -p "$F"
  echo ok >"$F/mode"
  cat /proc/sys/kernel/random/uuid >"$F/token"
  cat /proc/sys/kernel/random/uuid >"$F/project"
  printf 'sb_publishable_%s' "$(random)" >"$F/SUPABASE_ANON_KEY"
  printf 'sb_secret_%s' "$(random)" >"$F/SUPABASE_SERVICE_ROLE_KEY"
  printf '%s' "$(openssl rand -base64 32)" >"$F/LUEUR_SERVER_SECRET"
  printf '%s' "$(random)" >"$F/LUEUR_NOTIFICATION_DISPATCH_SECRET"
  printf '%s' "$(random)" >"$F/LUEUR_REVEAL_CALLER_SECRET"
  printf '%s' "$(random)" >"$F/LUEUR_BACKUP_DB_PASSWORD"
  printf '%s' "$(cat /proc/sys/kernel/random/uuid)" >"$F/LUEUR_BACKUP_S3_SECRET_KEY"
  printf '%s' "$(random)" >"$F/LUEUR_COCKPIT_TOKEN"
  echo 204 >"$F/push-mode"
  # Caractères que Node, Docker ou un shell pourraient interpréter.
  printf 'a#b"c\\n$HOME`d=%s' "$(random)" >"$F/LUEUR_SMTP_PASSWORD"
  api

  check 'première activation : attend les réglages' 2 "$(activate a)"
  sed -i -e "s/^SCW_PROJECT_ID=.*/SCW_PROJECT_ID=$(cat "$F/project")/" \
    -e 's|^SUPABASE_URL=.*|SUPABASE_URL=https://projet.supabase.co|' \
    -e 's|^LUEUR_SITE_URL=.*|LUEUR_SITE_URL=https://beta.test|' \
    -e 's/^LUEUR_SMTP_USER=.*/LUEUR_SMTP_USER=essai/' /opt/lueur/settings.conf
  check 'clé de lecture absente : refus' 1 "$(activate a)"
  install -d -m 700 /etc/lueur
  install -m 644 "$F/token" /etc/lueur/secret-manager-token
  check 'clé lisible par tous : refus' 1 "$(activate a)"
  chmod 600 /etc/lueur/secret-manager-token

  check 'déploiement' 0 "$(activate a)"
  check 'site servi par toute la chaîne' version=a "$(version)"
  # Port 80 réel, à côté du bloc HTTPS du même nom (ASVS 4.1.2).
  plain() { curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 5 --resolve beta.test:80:127.0.0.1 "http://beta.test$1"; }
  check 'en clair : API refusée' '403 ' "$(plain /api/item-reveal/x/photo)"
  check 'en clair : page renvoyée en HTTPS' '301 https://beta.test/espace' "$(plain /espace)"
  for name in "${SECRETS[@]}"; do
    check "Node lit $name à l'identique" "$(sha256sum <"$F/$name" | cut -d' ' -f1)" \
      "$(curl -s "http://127.0.0.1:8080/hash/$name")"
  done
  check 'droits des fichiers' '1000:400 0:400 0:700' \
    "$(stat -c '%u:%a' /run/lueur/runtime.conf /run/lueur/internal-header /run/lueur | xargs)"
  check 'aucun secret dans docker inspect' 0 "$(leaks sh -c 'docker inspect $(docker ps -aq)')"
  written=0
  for name in "${SECRETS[@]}"; do
    # /srv/fake est le faux Secret Manager, pas l'instance.
    grep -rqsF -- "$(cat "$F/$name")" /opt /etc /var/lib/docker/containers /var/log /var/tmp && written=$((written + 1))
  done
  check 'aucun secret sur le disque' 0 "$written"
  check 'minuteries actives' 'active active' "$(systemctl is-active lueur-dispatch.timer lueur-maintenance.timer | xargs)"
  systemctl start lueur-internal@notifications-dispatch.service lueur-internal@maintenance.service
  check 'route interne appelée avec le bon secret' success \
    "$(systemctl show -P Result lueur-internal@maintenance.service)"

  check 'version en panne : échec signalé' 1 "$(activate broken)"
  check 'version en panne : retour à la précédente' version=a "$(version)"
  # Réglage connu de la nouvelle version seulement : l'ancienne doit revenir quand
  # même, avec les réglages qui marchaient.
  echo 'LUEUR_NEW=1' >>/opt/lueur/settings.conf
  check 'nouveau réglage, version en panne : échec' 1 "$(activate broken)"
  check 'nouveau réglage : retour à la précédente' version=a "$(version)"
  check 'réglage refusé, même version : échec' 1 "$(activate a)"
  check 'réglage refusé, même version : site rétabli' 'version=a active' "$(version) $(systemctl is-active lueur-site)"
  check 'retour manuel avec les anciens réglages' 0 "$(activate a --keep-settings)"
  sed -i '$d' /opt/lueur/settings.conf

  # Connexion SSH coupée en plein déploiement : le retour arrière se fait quand même.
  deposit broken
  timeout -s KILL 2 bash /opt/lueur/releases/broken/activate.sh broken >/dev/null 2>&1
  check 'connexion coupée : activation toujours en cours' active "$(systemctl is-active lueur-activate)"
  for _ in $(seq 1 60); do systemctl is-active -q lueur-activate || break; sleep 1; done
  check 'connexion coupée : retour à la précédente' version=a "$(version)"

  check 'version suivante' 0 "$(activate c)"
  check 'version suivante servie' version=c "$(version)"
  check 'ménage : active et précédente gardées' 'a c' "$(ls /opt/lueur/releases | xargs)"

  # Sauvegardes : sans réglage, rien ne se lance ; un réglage oublié est signalé.
  systemctl start lueur-backup
  check 'sauvegardes non réglées : rien ne se lance' no "$(systemctl show -P ConditionResult lueur-backup)"
  echo 'LUEUR_BACKUP_S3_ACCESS_KEY=SCWAAAAAAAAAAAAAAAAA' >>/opt/lueur/settings.conf
  check 'sauvegardes réglées à moitié : refus' 1 "$(activate c)"
  {
    echo "LUEUR_BACKUP_RECIPIENT=age1$(printf 'q%.0s' $(seq 1 58))"
    echo LUEUR_BACKUP_DB_HOST=base.exemple.fr
    echo LUEUR_BACKUP_DB_USER=lueur_backup.projet
  } >>/opt/lueur/settings.conf
  check 'certificat de la base oublié : refus' 1 "$(activate c)"
  echo autorite >/opt/lueur/supabase-ca.crt
  check 'sauvegardes réglées' 0 "$(activate c)"
  systemctl start lueur-backup
  check 'sauvegarde lancée avec sa configuration' 'success oui' \
    "$(systemctl show -P Result lueur-backup) $(journalctl -u lueur-backup -o cat --no-pager | grep -q sauvegarde-lancee && echo oui || echo non)"
  check 'le site ne reçoit rien des sauvegardes' 0 "$(grep -cE 'BACKUP|SCW_' /run/lueur/runtime.conf)"
  check 'la sauvegarde ne reçoit pas la clé des secrets' 0 "$(grep -cF "$(cat "$F/token")" /run/lueur/backup.json)"
  check 'minuterie des sauvegardes active' active "$(systemctl is-active lueur-backup.timer)"
  systemctl start lueur-audit
  check 'copie du journal lancée' 'success oui' \
    "$(systemctl show -P Result lueur-audit) $(journalctl -u lueur-audit -o cat --no-pager | grep -q journal-copie && echo oui || echo non)"
  check 'minuterie du journal active' active "$(systemctl is-active lueur-audit.timer)"

  # Surveillance : journaux et état envoyés à Cockpit (ADR 0057).
  systemctl start lueur-watch
  check 'surveillance non réglée : rien ne se lance' no "$(systemctl show -P ConditionResult lueur-watch)"
  echo 'LUEUR_COCKPIT_LOGS_URL=http://127.0.0.1:9999' >>/opt/lueur/settings.conf
  check 'surveillance réglée à moitié : refus' 1 "$(activate c)"
  echo 'LUEUR_KEYS_EXPIRE_ON=2099-02-31' >>/opt/lueur/settings.conf
  check 'date impossible : refus' 1 "$(activate c)"
  sed -i '$s/31$/28/' /opt/lueur/settings.conf
  check 'surveillance réglée' 0 "$(activate c)"
  check 'le site ne reçoit rien de la surveillance' 0 "$(grep -cE 'COCKPIT|KEYS_EXPIRE' /run/lueur/runtime.conf)"
  check 'minuterie de la surveillance active' active "$(systemctl is-active lueur-watch.timer)"
  # Arrêtée : l'essai déclenche lui-même chaque passage.
  systemctl stop lueur-watch.timer
  systemctl start lueur-internal@maintenance lueur-internal@notifications-dispatch
  # Autorité locale de Caddy inconnue du système : un mauvais certificat, donc.
  check 'certificat non reconnu : signalé' 'certificate vivant' "$(watch)"
  install -d /etc/systemd/system/lueur-watch.service.d
  docker cp -q lueur-beta-caddy-1:/data/caddy/pki/authorities/local/root.crt /etc/ssl/caddy-test.crt
  chmod 644 /etc/ssl/caddy-test.crt
  # L'autorité locale émet pour 12 heures : durée minimale réduite pour l'essai.
  sed 's/^MIN_CERTIFICATE = .*/MIN_CERTIFICATE = timedelta(0)/' /opt/lueur/current/watch.py >/srv/watch.py
  printf '[Service]\nEnvironment=SSL_CERT_FILE=/etc/ssl/caddy-test.crt\nBindReadOnlyPaths=\nBindReadOnlyPaths=/srv/watch.py:/opt/lueur-watch/watch.py\n' \
    >/etc/systemd/system/lueur-watch.service.d/test.conf
  systemctl daemon-reload
  check 'tout va bien : seulement un signe de vie' vivant "$(watch)"

  systemd-cat -t sshd echo 'Accepted publickey for root (essai)'
  systemd-cat -t autre echo ligne-hors-sujet
  docker kill -s HUP lueur-beta-haproxy-1 >/dev/null
  systemctl start lueur-audit
  # Cockpit en panne : rien n'est perdu.
  echo 503 >"$F/push-mode"
  check 'Cockpit en panne : passage en échec' 'muet failed' "$(watch) $(systemctl is-failed lueur-watch)"
  echo 204 >"$F/push-mode"
  check 'Cockpit revenu' vivant "$(watch)"
  lines="$(pushed 'jq -r ".streams[] | .stream.source as \$s | .values[][1] | \"\(\$s) \(.)\""')"
  check 'connexion SSH envoyée après la panne' 1 "$(grep -c '^ssh Accepted publickey' <<<"$lines")"
  check 'unités de Lueur envoyées' oui "$(grep -q '^system journal-copie' <<<"$lines" && echo oui || echo non)"
  check 'autres programmes : rien' 0 "$(grep -c ligne-hors-sujet <<<"$lines")"
  check 'secrets jamais envoyés' 0 "$(leaks echo "$lines")"
  watch >/dev/null
  check 'lignes envoyées une seule fois' 0 "$(grep -c 'Accepted publickey' "$F/pushed.jsonl")"

  forget() { rm -f /var/lib/private/lueur-watch/lost; }
  echo 400 >"$F/push-mode"
  systemd-cat -t sshd echo refusee
  watch >/dev/null
  echo 204 >"$F/push-mode"
  check 'lignes refusées pour toujours : signalé au passage suivant' 'logs vivant' "$(watch)"
  forget
  echo position-invalide >/var/lib/private/lueur-watch/cursor
  check 'position invalide : signalée' 'logs vivant' "$(watch)"
  forget
  check 'position invalide : reprise seule' vivant "$(watch)"
  check 'journaux de nouveau envoyés' oui "$(grep -q 'Accepted publickey' "$F/pushed.jsonl" && echo oui || echo non)"

  touch -d '27 hours ago' /var/lib/lueur/backup
  rm /var/lib/lueur/audit
  docker stop -t 1 lueur-beta-web-1 >/dev/null
  check 'site arrêté, sauvegarde et copie en retard' 'audit backup site vivant' "$(watch)"
  docker start lueur-beta-web-1 >/dev/null
  sleep 2
  watch >/dev/null
  lines="$(pushed 'jq -r ".streams[] | .stream.source as \$s | .values[][1] | \"\(\$s) \(.)\""')"
  check 'IP, codes et adresses retirés, heure gardée' 'web 16:24:00 [ip]:443->[ip]:5555 [[ip]]:443 /auth/callback?[retiré] pour:[ip]: fin' \
    "$(grep '^web 16:24' <<<"$lines" | sort -u)"
  check 'ligne longue envoyée' oui "$(grep -qE '^web x{6000}$' <<<"$lines" && echo oui || echo non)"
  check 'journal du site envoyé' oui "$(pushed 'jq -r ".streams[].stream.source"' | grep -qx web && echo oui || echo non)"
  sed -i "s/^LUEUR_KEYS_EXPIRE_ON=.*/LUEUR_KEYS_EXPIRE_ON=$(date -d '+5 days' +%F)/" /opt/lueur/settings.conf
  check 'nouvelle échéance' 0 "$(activate c)"
  systemctl stop lueur-watch.timer
  systemctl start lueur-backup lueur-audit
  check 'clés bientôt expirées : rappel' 'keys vivant' "$(watch)"

  # Pannes de lecture : le site en place ne doit pas bouger.
  echo 403 >"$F/mode"
  check 'droits insuffisants : échec' 1 "$(activate a)"
  check 'droits insuffisants : site toujours servi' version=c "$(version)"
  echo redirect >"$F/mode"
  activate a >/dev/null
  check 'redirection : clé jamais transmise' absent "$([[ -e "$F/redirect-followed" ]] && echo transmise || echo absent)"
  echo ok >"$F/mode"
  cp "$F/SUPABASE_ANON_KEY" /srv/anon
  cp "$F/SUPABASE_SERVICE_ROLE_KEY" "$F/SUPABASE_ANON_KEY"
  check 'clés Supabase inversées : refus' 1 "$(activate a)"
  cp /srv/anon "$F/SUPABASE_ANON_KEY"
  echo 'LUEUR_SMTP_PASSWORD=egare' >>/opt/lueur/settings.conf
  check 'secret rangé dans les réglages : refus' 1 "$(activate a)"
  sed -i '$d' /opt/lueur/settings.conf
  echo truncated >"$F/mode"
  check 'réponse coupée : nouvel essai réussi' 0 "$(activate c)"
  check 'même version réactivée : secours gardé' 'a c' "$(ls /opt/lueur/releases | xargs)"
  check 'aucun secret dans les journaux' '0 0' "$(leaks journalctl --no-pager) $(leaks cat /srv/activate.log)"
else
  # L'API est arrêtée depuis le redémarrage : panne de Secret Manager à 4 h.
  check 'mémoire vidée par le redémarrage' absent "$([[ -e /run/lueur/runtime.conf ]] && echo present || echo absent)"
  check 'lecture des secrets : réessaie' activating "$(systemctl is-active lueur-secrets)"
  check 'site arrêté en attendant' '' "$(version)"
  api
  for _ in $(seq 1 60); do [[ "$(systemctl is-active lueur-site)" == active ]] && break; sleep 1; done
  check 'site revenu de lui-même' version=c "$(version)"
fi
finish
