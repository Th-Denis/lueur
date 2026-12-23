# Infrastructure de la bêta

Décision et raisons : [ADR 0054](../../docs/adr/0054-hebergement-beta.md). **Rien n'est encore
créé chez Scaleway.**

| Dossier     | Contenu                                                                          |
| ----------- | -------------------------------------------------------------------------------- |
| `tofu/`     | Instance, pare-feu, nom DNS, secrets (sans valeurs), droits, buckets             |
| `instance/` | Caddy (HTTPS) → HAProxy (limite de débit par IP) → site, secrets, unités systemd |
| `deploy.sh` | Construit une version de `main`, la transfère et l'active                        |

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
bash test/deploy.sh       # déploiement complet sur une instance jetable, une à trois minutes
```

La CI lance ces vérifications à chaque PR (job « Infrastructure de la bêta »), sauf
`test/deploy.sh`, à lancer à la main avant de modifier le déploiement.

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

## Premier déploiement

1. **Valeurs des secrets** : les coller dans la console Scaleway (Secret Manager, dossier `/site`),
   sans espace ni saut de ligne à la fin. Celles que le site génère passent par le presse-papiers,
   sans s'afficher (Git Bash) ; vider ensuite l'historique du presse-papiers (Windows + V) :

   ```bash
   openssl rand -base64 32 | tr -d '\n' | clip                 # LUEUR_SERVER_SECRET
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' | clip # les deux suivantes, une valeur chacune
   ```

   `LUEUR_NOTIFICATION_DISPATCH_SECRET` et `LUEUR_REVEAL_CALLER_SECRET` : la seconde se colle aussi
   dans les secrets des Edge Functions, dans la console Supabase (ADR 0052).

2. **Empreinte SSH** : au premier `ssh root@<adresse>`, comparer l'empreinte affichée avec celle de la
   console Scaleway (journal de démarrage de l'instance). `deploy.sh` refuse une instance inconnue.
3. **Clé de lecture** : créer une clé d'API pour l'application `lueur-beta-instance` (sortie
   `instance_application_id`), avec une expiration, puis déposer sa clé secrète sans qu'elle passe
   dans l'historique du terminal :

   ```bash
   read -rs TOKEN && printf '%s' "$TOKEN" | ssh -i <clé> root@<adresse> \
     'install -d -m 700 /etc/lueur && umask 077 && cat > /etc/lueur/secret-manager-token'; unset TOKEN
   ```

4. `LUEUR_BETA_HOST=root@<adresse> LUEUR_BETA_SSH_KEY=<clé> bash infra/beta/deploy.sh`. Au premier
   passage, le script s'arrête et demande de compléter `/opt/lueur/settings.conf`, puis se relance.

## Exploitation

- **Déployer** : la même commande, depuis un commit de `main`. Les migrations et les Edge Functions
  se déploient à part. Si la nouvelle version ne répond pas, la précédente est remise en service et
  la commande échoue.
- **Revenir en arrière** : sur l'instance,
  `bash /opt/lueur/releases/<version>/activate.sh <version> --keep-settings`. La version active et la
  précédente sont gardées, chacune avec les réglages qui marchaient.
- **Changer un réglage** : modifier `/opt/lueur/settings.conf`, puis relancer le déploiement.
- **Changer un secret** : nouvelle version dans Secret Manager, puis, sur l'instance,
  `systemctl restart lueur-secrets lueur-site`. Désactiver ensuite l'ancienne version.
- **Clé de lecture expirée** : le site en marche continue, mais **ne reviendrait pas après un
  redémarrage**. Noter l'échéance et remplacer la clé avant (étape 3 ci-dessus).

## Règles

- **Aucune valeur secrète dans OpenTofu** : ni `scaleway_secret_version`, ni
  `scaleway_iam_api_key`, ni donnée de démarrage.
- **Ne pas passer `audit_lock_mode` à `COMPLIANCE` avant l'ouverture** : personne ne peut ensuite
  effacer une copie avant 90 jours.
- Changer `cloud-init.yaml` ne reconfigure pas une instance déjà créée.

## Avant d'ouvrir la bêta

- [ ] Premier déploiement, puis redémarrage de l'instance : le site doit revenir seul (déjà testé sur
      une instance jetable)
- [ ] Aucun espace d'échange (`swapon --show` vide), sinon la mémoire de `/run` pourrait finir sur le
      disque
- [ ] Alerte si le site ne répond plus, et rappel avant l'expiration de la clé de lecture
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
