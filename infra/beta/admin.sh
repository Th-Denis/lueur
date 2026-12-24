#!/usr/bin/env bash
# OpenTofu avec la clé d'administration temporaire (README, « Amorçage »).
#
#   bash infra/beta/admin.sh plan    aperçu : ne crée que l'espace d'état
#   bash infra/beta/admin.sh apply   applique l'aperçu enregistré, après confirmation
#
# Les secrets sont demandés sans s'afficher et ne vivent que le temps du script :
# ni fichier, ni historique du terminal, ni argument de commande.
set -euo pipefail
cd "$(dirname "$0")/tofu"

action="${1:-}"
[[ "$action" == plan || "$action" == apply ]] || { echo "Usage : admin.sh plan|apply" >&2; exit 2; }
[[ -f terraform.tfvars ]] || { echo "terraform.tfvars manque (modèle : terraform.tfvars.example)." >&2; exit 2; }
if grep -q REMPLACER terraform.tfvars; then echo "terraform.tfvars : valeur REMPLACER à compléter." >&2; exit 2; fi
if [[ "$action" == apply && ! -f beta.tfplan ]]; then echo "Aucun aperçu : lance d'abord « plan »." >&2; exit 2; fi

BUCKET=lueur-beta-tofu-state
project="$(sed -n 's/^project_id *= *"\(.*\)"/\1/p' terraform.tfvars)"
[[ "$project" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || { echo "terraform.tfvars : project_id illisible." >&2; exit 2; }

# Saisie masquée elle aussi : la clé secrète collée ici par erreur resterait
# affichée dans le terminal. L'identifiant n'est montré qu'une fois reconnu.
read -rsp "Identifiant de la clé d'administration (SCW…, rien ne s'affiche) : " SCW_ACCESS_KEY; echo
[[ "$SCW_ACCESS_KEY" =~ ^SCW[A-Z0-9]{17}$ ]] || { echo "Ce n'est pas un identifiant SCW… (clé secrète collée ici ?)." >&2; exit 2; }
echo "  $SCW_ACCESS_KEY"
read -rsp "Clé secrète (rien ne s'affiche) : " SCW_SECRET_KEY; echo
# IFS vide : sinon, des espaces en début ou en fin de phrase disparaîtraient.
IFS= read -rsp "Phrase de passe de l'état : " TF_VAR_state_passphrase; echo
((${#TF_VAR_state_passphrase} >= 32)) || { echo "Phrase de passe : 32 caractères au moins." >&2; exit 2; }
# Une clé secrète Scaleway (UUID) dépasse 32 caractères : restée dans le
# presse-papiers, elle chiffrerait l'état, puis serait supprimée.
if [[ "$TF_VAR_state_passphrase" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]; then
  echo "Cette phrase de passe a la forme d'une clé secrète Scaleway : refusée." >&2
  exit 2
fi
# Le bucket de l'état se lit avec la même clé, sous les noms d'AWS.
export SCW_ACCESS_KEY SCW_SECRET_KEY TF_VAR_state_passphrase
# Git Bash réécrit les variables qui ressemblent à un chemin (« /abc » devient
# « C:/Program Files/Git/abc ») : l'état ne s'ouvrirait plus depuis Linux.
export MSYS2_ENV_CONV_EXCL=TF_VAR_state_passphrase
export AWS_ACCESS_KEY_ID="$SCW_ACCESS_KEY" AWS_SECRET_ACCESS_KEY="$SCW_SECRET_KEY"

if [[ "$action" == plan ]]; then
  # Si cet aperçu échoue, « apply » ne doit pas reprendre le précédent.
  rm -f beta.tfplan
  if ! scw object bucket get "$BUCKET" region=fr-par >/dev/null 2>&1; then
    scw object bucket create "$BUCKET" enable-versioning=true acl=private region=fr-par >/dev/null
  fi
  # L'espace naît dans le projet par défaut de la CLÉ : on refuse tout autre
  # projet, d'où l'instance ou un autre site pourrait l'atteindre.
  info="$(scw object bucket get "$BUCKET" region=fr-par)"
  owner="$(awk '$1 == "Owner" { print $2 }' <<<"$info")"
  if [[ "$owner" != "$project" ]] || ! grep -Eq '^EnableVersioning +true' <<<"$info"; then
    echo "L'espace $BUCKET n'est pas dans le projet de la bêta, ou n'a pas de versions : rien d'autre n'est fait." >&2
    echo "S'il vient d'être créé, donc vide, le supprimer avant de recommencer." >&2
    exit 1
  fi
  tofu init -input=false -lockfile=readonly
  # Tant qu'aucun état n'existe, rien ne contredit une faute de frappe : on
  # confirme. Ensuite, une mauvaise phrase échoue ici, au déchiffrement.
  state="$(tofu state pull)"
  if [[ -z "$state" ]]; then
    IFS= read -rsp "Aucun état encore, phrase de passe une seconde fois : " again; echo
    [[ "$again" == "$TF_VAR_state_passphrase" ]] || { echo "Les deux saisies diffèrent." >&2; exit 2; }
    unset again
  fi
  unset state
  tofu plan -input=false -out=beta.tfplan
  echo "Aperçu enregistré. Rien n'est créé, sauf l'espace d'état."
else
  echo "Aperçu du $(date -r beta.tfplan '+%d/%m/%Y à %H:%M')"
  if ! preview="$(tofu show -no-color beta.tfplan 2>/dev/null)"; then
    echo "Aperçu illisible : la phrase de passe n'est pas celle de l'aperçu. Rien n'est créé." >&2
    echo "Recommence avec la bonne, ou refais un aperçu (admin.sh plan)." >&2
    exit 1
  fi
  # En entier : une plage SSH changée ne se voit pas dans un résumé.
  echo "$preview"
  counts="$(grep -E '^Plan: ' <<<"$preview" || true)"
  if [[ -z "$counts" ]]; then
    echo "Aucune ressource à changer : rien n'est appliqué."
    rm -f beta.tfplan
    exit 0
  fi
  # Pas de question d'OpenTofu sur un plan enregistré : on la pose ici. Remplacer
  # une ressource la détruit d'abord : le mot à taper est alors différent.
  word=oui
  [[ "$counts" == *" 0 to destroy"* ]] || { word=detruire; echo "ATTENTION : cet aperçu DÉTRUIT des ressources."; }
  read -rp "Appliquer ces changements, dont certains payants ? Taper « $word » : " answer
  [[ "$answer" == "$word" ]] || { echo "Abandon, rien n'est changé."; exit 1; }
  tofu apply -input=false beta.tfplan
  rm -f beta.tfplan
fi
