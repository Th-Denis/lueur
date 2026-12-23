# Infrastructure de la bêta

Décision et raisons : [ADR 0054](../../docs/adr/0054-hebergement-beta.md). **Rien n'est encore
créé chez Scaleway.**

| Dossier     | Contenu                                                                     |
| ----------- | --------------------------------------------------------------------------- |
| `tofu/`     | Instance, pare-feu, nom DNS, secrets (sans valeurs), droits, buckets        |
| `instance/` | Caddy (HTTPS) → HAProxy (limite de débit par IP) → site, et le test associé |

## Vérifier sans compte Scaleway

Ces commandes ne créent rien et n'ont besoin d'aucun identifiant :

```bash
cd infra/beta/tofu
export TF_VAR_state_passphrase=phrase-de-passe-de-test-sans-valeur-0000
tofu fmt -check -recursive
tofu init -backend=false
tofu validate
tofu test            # fournisseur simulé

cd ../instance
bash test/rate-limit.sh   # Docker requis, environ une minute
sudo bash test/connlimit.sh   # Linux seulement (module absent de Docker Desktop)
```

La CI lance toutes ces vérifications à chaque PR (job « Infrastructure de la bêta »).

## Amorçage (une seule fois, après accord de Thibaut)

1. Créer un **projet Scaleway réservé à la bêta**, puis une clé d'API d'administration,
   portée par une application dédiée, limitée aux droits nécessaires, avec une expiration courte.
   La supprimer après usage.
2. Créer à la main le bucket `lueur-beta-tofu-state` (Paris, privé) et activer ses versions.
3. Générer la phrase de passe de l'état (32 caractères au moins), la ranger dans le gestionnaire
   de mots de passe **et** dans une copie hors ligne. Perdue, l'état devient illisible.
4. Copier `terraform.tfvars.example` en `terraform.tfvars` et le compléter.
5. Donner par l'environnement, jamais dans un fichier : `TF_VAR_state_passphrase`,
   `SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `AWS_ACCESS_KEY_ID` et `AWS_SECRET_ACCESS_KEY` (les mêmes
   clés Scaleway, pour le bucket de l'état).
6. `tofu init`, puis vérifier le verrou : pendant qu'un `tofu plan` tourne, un second doit être
   refusé.
7. `tofu plan -out=beta.tfplan`, relire, puis `tofu apply beta.tfplan`.

La zone DNS `lueur.photo` se trouve dans le projet de l'alpha : la clé d'administration doit aussi
pouvoir la modifier.

## Règles

- **Aucune valeur secrète dans OpenTofu** : ni `scaleway_secret_version`, ni
  `scaleway_iam_api_key`, ni donnée de démarrage.
- **Ne pas passer `audit_lock_mode` à `COMPLIANCE` avant l'ouverture** : personne ne peut ensuite
  effacer une copie avant 90 jours.
- Changer `cloud-init.yaml` ne reconfigure pas une instance déjà créée.

## Avant d'ouvrir la bêta

- [ ] Script de déploiement et lecture des secrets dans `/run/lueur/runtime.conf`. `/run` est vidé à
      chaque redémarrage : une unité systemd doit écrire le fichier **avant** Docker (mode 400, uid
      1000), sinon le site reste arrêté après le redémarrage de 4 h. À vérifier en redémarrant
- [ ] Limite de débit vérifiée **sur l'instance**, depuis deux connexions différentes : une adresse
      bloquée ne doit pas bloquer l'autre
- [ ] Plafond de connexions actif : `systemctl is-active lueur-connlimit`, puis plus de 100 connexions
      ouvertes depuis un poste (déjà testé en CI, sur un réseau simulé)
- [ ] Clé de lecture des secrets : droit suffisant pour lire par nom, expiration, adresse limitée
- [ ] Sauvegardes chiffrées et restauration testée
- [ ] Export du journal d'audit ; vérifier en `GOVERNANCE` que l'expiration automatique n'efface pas
      une version encore verrouillée ; puis verrou `COMPLIANCE`
- [ ] Journaux et alertes dans Cockpit
- [ ] Supabase Pro et bascule du nom principal
- [ ] Alpha arrêtée, configuration effacée, secrets renouvelés (ADR 0054, D7)
