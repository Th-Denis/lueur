#!/usr/bin/env bash
# Active une version déjà transférée sur l'instance de la bêta. Lancé en root par
# ../deploy.sh, ou à la main pour revenir en arrière :
#   bash /opt/lueur/releases/<version>/activate.sh <version> [--keep-settings]
#
# Si la nouvelle version ne répond pas, la précédente est remise en service et le
# script échoue. Coupure normale : quelques secondes, le temps de recréer les
# conteneurs (une seule machine, ADR 0054).
#
# Réglages : /opt/lueur/settings.conf est copié dans la version activée, qui
# garde ainsi ceux avec lesquels elle marche. Un réglage ajouté pour une nouvelle
# version n'empêche donc pas de revenir à l'ancienne. --keep-settings réutilise
# la copie déjà enregistrée au lieu du fichier commun.
set -euo pipefail

ROOT=/opt/lueur
TAG="${1:?version attendue}"
KEEP="${2:-}"
[[ "$TAG" =~ ^[0-9a-z][0-9a-z-]{0,40}$ ]] || { echo 'ERREUR : version invalide.' >&2; exit 1; }
[[ -z "$KEEP" || "$KEEP" == --keep-settings ]] || { echo 'ERREUR : option inconnue.' >&2; exit 1; }
RELEASE="$ROOT/releases/$TAG"
[[ -d "$RELEASE" ]] || { echo "ERREUR : version $TAG absente." >&2; exit 1; }

# Exécuté dans sa propre unité systemd : une connexion SSH coupée n'interrompt
# pas un retour arrière, et le nom unique interdit deux activations à la fois.
if [[ "${LUEUR_ACTIVATE_UNIT:-}" != 1 ]]; then
  since="$(date +%s)"
  code=0
  systemd-run --quiet --collect --wait --unit=lueur-activate --setenv=LUEUR_ACTIVATE_UNIT=1 \
    /bin/bash "$RELEASE/activate.sh" "$@" || code=$?
  journalctl --unit=lueur-activate --since="@$since" --output=cat --no-pager
  exit "$code"
fi

if [[ ! -f "$ROOT/settings.conf" ]]; then
  install -m 600 "$RELEASE/settings.conf.example" "$ROOT/settings.conf"
fi
if grep -Eq '^[^#]*REMPLACER' "$ROOT/settings.conf"; then
  echo "EN ATTENTE : complète $ROOT/settings.conf (valeurs REMPLACER), puis relance."
  exit 2
fi

# Le site répond-il vraiment ? La maintenance prouve d'un coup la configuration,
# le secret interne et l'accès à Supabase. C'est un vrai passage de maintenance
# (purges, alertes éventuelles), le même que chaque heure. La page d'accueil,
# elle, passe par Caddy et HAProxy.
healthy() {
  local host left deadline=$((SECONDS + 180))
  host="$(sed -n 's/^LUEUR_SITE_HOST=//p' /run/lueur/site.conf)"
  while ((SECONDS < deadline)); do
    # Conteneurs tout juste recréés : un seul redémarrage signifie que le site
    # plante. Inutile de prolonger la coupure.
    if [[ "$(docker inspect -f '{{.RestartCount}}' lueur-beta-web-1 2>/dev/null)" != 0 ]]; then
      echo 'Le site plante au démarrage.'
      return 1
    fi
    # Jamais 0 : pour curl, ce serait « sans limite ».
    left=$((deadline - SECONDS))
    ((left > 0)) || return 1
    if curl -fsS -o /dev/null --max-time "$left" -X POST \
      -H @/run/lueur/internal-header http://127.0.0.1:8080/api/internal/maintenance 2>/dev/null; then
      # -k : au tout premier déploiement, le certificat n'est pas encore obtenu.
      # L'appel ne quitte pas la machine et ne porte aucun secret.
      if curl -fksS -o /dev/null --max-time 10 --resolve "$host:443:127.0.0.1" "https://$host/" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 2
  done
  return 1
}

# Appelée dans un `if`, où `set -e` ne joue plus : chaque étape est vérifiée.
switch_to() {
  local release="$ROOT/releases/$1"
  install -m 644 "$release"/systemd/* /etc/systemd/system/ &&
    # Remplacement atomique du lien : jamais d'instant sans version courante.
    ln -sfn "releases/$1" "$ROOT/current.new" &&
    mv -T "$ROOT/current.new" "$ROOT/current" &&
    systemctl daemon-reload &&
    systemctl enable --quiet lueur-secrets.service lueur-site.service &&
    # Des secrets illisibles arrêtent tout ici : les conteneurs en place tournent
    # toujours. Délai : le script de lecture, lui, réessaierait sans fin.
    timeout 120 systemctl restart lueur-secrets.service &&
    systemctl restart lueur-site.service &&
    healthy
}

previous=''
if [[ -L "$ROOT/current" ]]; then
  previous="$(basename "$(readlink "$ROOT/current")")"
fi

# Copie enregistrée mise de côté : même version relancée avec de mauvais
# réglages, on reviendra aux bons.
if [[ -f "$RELEASE/settings.last" ]]; then
  # Activation précédente interrompue : cette copie est la dernière valable.
  mv "$RELEASE/settings.last" "$RELEASE/settings.conf"
fi
if [[ -f "$RELEASE/settings.conf" ]]; then
  cp -p "$RELEASE/settings.conf" "$RELEASE/settings.last"
elif [[ -n "$KEEP" ]]; then
  echo "ERREUR : aucun réglage enregistré pour $TAG."
  exit 1
fi
if [[ -z "$KEEP" ]]; then
  install -m 600 "$ROOT/settings.conf" "$RELEASE/settings.conf"
fi

if ! switch_to "$TAG"; then
  echo "ERREUR : la version $TAG ne démarre pas."
  journalctl -u lueur-secrets -u lueur-site -n 12 --no-pager -o cat || true
  if [[ -f "$RELEASE/settings.last" ]]; then
    mv "$RELEASE/settings.last" "$RELEASE/settings.conf"
  fi
  if [[ -z "$previous" ]]; then
    # Rien à rétablir : ne pas laisser cette version passer pour un secours.
    rm -f "$ROOT/current"
  elif switch_to "$previous"; then
    echo "Version précédente ($previous) remise en service, avec ses réglages."
  else
    echo "ERREUR : retour à $previous non confirmé. Si les secrets sont illisibles, les conteneurs en place tournent encore : voir journalctl -u lueur-secrets -u lueur-site."
  fi
  exit 1
fi
rm -f "$RELEASE/settings.last"
systemctl enable --quiet --now lueur-dispatch.timer lueur-maintenance.timer \
  lueur-backup.timer lueur-audit.timer lueur-watch.timer

# Version de secours : inchangée quand on relance la version déjà active.
if [[ -n "$previous" && "$previous" != "$TAG" ]]; then
  ln -sfn "releases/$previous" "$ROOT/previous"
fi
backup="$(basename "$(readlink "$ROOT/previous" || true)")"

# Ménage : la version active et celle de secours restent.
for release in "$ROOT"/releases/*/; do
  name="$(basename "$release")"
  if [[ "$name" != "$TAG" && "$name" != "$backup" ]]; then
    docker image rm "lueur-web:$name" "lueur-backup:$name" >/dev/null 2>&1 || true
    rm -rf -- "${ROOT:?}/releases/$name"
  fi
done
echo "Site démarré (version $TAG)."
