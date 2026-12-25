# Infrastructure de la bêta

Décision et raisons : [ADR 0054](../../docs/adr/0054-hebergement-beta.md). **Infrastructure créée
le 2026-12-24, site pas encore déployé.**

| Dossier                | Contenu                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `tofu/`                | Instance, pare-feu, nom DNS, secrets (sans valeurs), droits, buckets                                |
| `instance/`            | Caddy (HTTPS) → HAProxy (limite de débit par IP) → site, secrets, unités systemd                    |
| `backup/`              | Sauvegarde chiffrée et restauration ([ADR 0055](../../docs/adr/0055-sauvegardes-chiffrees-beta.md)) |
| `cockpit/`             | Alertes ([ADR 0057](../../docs/adr/0057-surveillance-cockpit.md))                                   |
| `admin.sh`             | OpenTofu avec la clé d'administration temporaire                                                    |
| `provision-secrets.py` | Crée et range les secrets du premier déploiement                                                    |
| `deploy.sh`            | Construit une version de `main`, la transfère et l'active                                           |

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

cd ..
bash cockpit/test/alerts.sh   # alertes sur un vrai Loki, moins d'une minute
python test/provision_secrets_test.py   # secrets, avec de faux services (pas encore dans la CI)
```

La CI lance ces vérifications à chaque PR (job « Infrastructure de la bêta »).

La sauvegarde et la restauration s'essaient avec la pile Supabase locale, seulement lue, en deux
minutes environ. La CI le fait aussi, dans le job « Base de données », pour voir une migration qui
casserait la restauration.

```bash
pnpm exec supabase start
bash infra/beta/backup/test/backup.sh
```

## Amorçage (une seule fois, après accord de Thibaut)

1. Deux projets Scaleway : `lueur-beta`, et `lueur-beta-copies` pour les sauvegardes et le journal
   d'audit (`storage_project_id`). **Créés le 2026-12-23.**
2. Une application IAM d'administration, avec ces droits. **Aussi puissante qu'un compte
   propriétaire** : gérer les politiques permet de s'accorder tout autre droit.
   - `lueur-beta` : Instances, Block Storage, Object Storage, Secret Manager, Observability et clés
     SSH, en accès complet ;
   - `lueur-beta-copies` : Object Storage, accès complet ;
   - `dev`, où se trouve la zone `lueur.photo` : domaines et DNS, accès complet ;
   - organisation : gestion des applications et des politiques IAM.
3. Pour elle, une clé d'API à expiration courte. **Projet par défaut d'Object Storage :
   `lueur-beta`**, sinon l'espace d'état naît ailleurs (`admin.sh` le refuse).
4. Une phrase de passe pour l'état (32 caractères au moins), dans le gestionnaire de mots de passe
   **et** dans une copie hors ligne. Perdue, l'état devient illisible.
5. Copier `terraform.tfvars.example` en `terraform.tfvars` et le compléter (aucun secret).
6. `bash infra/beta/admin.sh plan` : demande les secrets sans les afficher, crée le bucket
   `lueur-beta-tofu-state` et enregistre l'aperçu. Vérifier le verrou : pendant qu'il tourne, un
   second doit être refusé.
   Les secrets collés restent dans l'historique du presse-papiers : le vider (Windows + V).
7. Relire l'aperçu, puis `bash infra/beta/admin.sh apply`.
8. **Supprimer la clé, l'application et sa politique**, et vérifier dans la console.

## Premier déploiement

1. **Projet Supabase** `Lueur - Beta` (Paris, comptes fictifs) : créé dans la console, puis
   migrations envoyées avec `--remote=<ref>`. Le dépôt reste lié à l'alpha : **toujours nommer la
   cible**.
2. **Empreinte SSH** : au premier `ssh root@<adresse>`, comparer l'empreinte affichée avec celle que
   l'instance publie dans l'API
   (`scw instance user-data get server-id=<id> key=ssh-host-fingerprints`). Le script suivant et
   `deploy.sh` refusent une instance inconnue.
3. **Secrets** : une commande, lancée par Thibaut. Elle n'affiche aucune valeur, ne remplace jamais un
   secret déjà rempli, et se relance après un arrêt pour reprendre où elle en était.

   ```bash
   python infra/beta/provision-secrets.py --check   # ne fait que lire
   python infra/beta/provision-secrets.py           # depuis main, à jour
   ```

   Elle remplit les six secrets du site, donne à l'Edge Function son secret (ADR 0052), règle les
   emails, envoie `supabase/config.jsonc` avec les adresses de la bêta, puis crée la clé de lecture
   de l'instance. **Noter les échéances affichées** (`LUEUR_KEYS_EXPIRE_ON`). Déployer ensuite
   `reveal-item`, qui ne démarre pas sans son secret.

4. `LUEUR_BETA_HOST=root@<adresse> LUEUR_BETA_SSH_KEY=<clé> bash infra/beta/deploy.sh`. Au premier
   passage, le script s'arrête et demande de compléter `/opt/lueur/settings.conf`, puis se relance.

## Sauvegardes

À régler avant l'ouverture. Tant que ce n'est pas fait, rien n'est lancé.

1. **Paire de clés**, sur le poste d'administration, dans une fenêtre que personne d'autre ne voit :

   ```bash
   docker build -t lueur-backup infra/beta/backup
   docker run --rm --network none --entrypoint age-keygen lueur-backup
   ```

   Ranger la ligne `AGE-SECRET-KEY-…` dans le gestionnaire de mots de passe **et** dans une copie
   hors ligne, jamais sur l'instance. Perdue, les sauvegardes sont illisibles. La ligne `age1…` est
   publique.

2. **Compte de base** : exécuter `infra/beta/backup/backup-role.sql` par `psql`, puis, dans la même
   session, `\password lueur_backup` avec un mot de passe généré comme les autres secrets. Le ranger
   dans Secret Manager (`LUEUR_BACKUP_DB_PASSWORD`).
3. **Clé du bucket** : clé d'API pour l'application `lueur-beta-backup` (sortie
   `backup_application_id`), avec une expiration et, comme projet par défaut d'Object Storage, celui
   des copies. Partie secrète dans Secret Manager (`LUEUR_BACKUP_S3_SECRET_KEY`).
4. **Certificat** : console Supabase, Database, SSL ; à déposer dans `/opt/lueur/supabase-ca.crt`
   (mode 644).
5. Compléter les quatre réglages des sauvegardes dans `/opt/lueur/settings.conf` (hôte : « Session
   pooler », port 5432), puis relancer le déploiement.
6. `systemctl start lueur-backup`, puis `journalctl -u lueur-backup`.

**Vérifier chaque semaine**, depuis un poste d'administration, que la dernière sauvegarde s'ouvre et
qu'elle date de la nuit. Il faut une clé Scaleway temporaire, limitée à la lecture du projet des
copies. Le script demande les secrets sans les afficher et les garde en mémoire. Reconstruire
l'image depuis `main` avant chaque usage, pour avoir les derniers correctifs :

```bash
docker build -t lueur-backup infra/beta/backup
docker run --rm -it --read-only --tmpfs /tmp:uid=70,mode=700 -v /work \
  -e LUEUR_RESTORE_S3_ACCESS_KEY=<SCW…> lueur-backup restore.py --check
```

« Remplacé(s) ou étranger(s) » : regarder les versions du dossier `db/` dans la console Scaleway. Deux
versions du même fichier, de même taille et à quelques secondes d'écart, viennent d'un envoi répété
après une erreur réseau. Tout autre cas est à traiter comme un piratage.

**Restaurer**, dans un projet Supabase vide où les migrations de la sauvegarde sont appliquées. Après
un piratage, choisir une sauvegarde **antérieure** (`--list`) :

```bash
docker run --rm -it --read-only --tmpfs /tmp:uid=70,mode=700 -v /work \
  -v "<dossier du certificat>:/restore:ro" \
  -e LUEUR_RESTORE_PROJECT=<ref du projet vide> -e LUEUR_RESTORE_DB_HOST=<son pooler> \
  -e LUEUR_RESTORE_S3_ACCESS_KEY=<SCW…> \
  lueur-backup restore.py            # --media-only pour reprendre les fichiers
```

- **Avant de rouvrir** : ressaisir les secrets du coffre et des Edge Functions, refaire les
  suppressions de comptes demandées depuis la sauvegarde, puis brancher le site sur ce projet.
- **Après un piratage de l'instance** : renouveler aussi la clé du bucket, le jeton de Cockpit et
  le mot de passe de `lueur_backup`. Une sauvegarde ou un fichier remplacés restent lisibles **7 jours** comme ancienne
  version. Avec le compte d'administration, supprimer la version hostile dans la console Scaleway :
  l'ancienne redevient la version courante. S'il faut la renvoyer à la main, sa date change, et
  `restore.py --ignore-date <nom>` l'accepte ; ne s'en servir que pour un fichier retrouvé soi-même.
- **Après un simple essai** : supprimer le projet Supabase d'essai, il contient des données réelles.

## Journal de sécurité

Copié toutes les 15 minutes dans un bucket verrouillé
([ADR 0056](../../docs/adr/0056-copie-verrouillee-du-journal.md)), dès que les sauvegardes sont
réglées. Suivi : `journalctl -u lueur-audit`.

**Vérifier chaque semaine**, en même temps que la sauvegarde, et après tout incident. Même clé
Scaleway temporaire et même clé privée ; compte de base en lecture seule :

```bash
docker run --rm -it --memory 2g --read-only --tmpfs /tmp:uid=70,mode=700 -v /work \
  -v "<dossier du certificat>:/restore:ro" \
  -e LUEUR_AUDIT_DB_HOST=<pooler> -e LUEUR_AUDIT_DB_USER=lueur_backup.<ref> \
  -e LUEUR_RESTORE_S3_ACCESS_KEY=<SCW…> lueur-backup audit_check.py
```

- « EFFACÉ » ou « MODIFIÉ » : quelqu'un a contourné la protection de la base. Traiter comme un
  incident ([procédure](../../docs/securite/incident.md)) ; l'événement d'origine est affiché.
- « BASE ILLISIBLE » : relancer avant de conclure. Une simple coupure fait ressortir tous les
  événements copiés comme effacés.
- « AUCUNE COPIE » : instance arrêtée, ou copie empêchée. Comparer avec `journalctl`. Une fois la
  cause connue, `--since AAAA-MM-JJ` tait les périodes précédentes et leurs événements jamais copiés,
  jamais un effacement.
- « COPIE SUSPECTE » ou « COPIES CONTRADICTOIRES » : l'instance a pu être piratée. Un envoi
  répété par erreur réseau peut aussi laisser une ancienne version, au contenu identique. Une fausse
  copie examinée, que le verrou empêche de retirer, s'écarte par `--ignore <nom>`.
- Après une restauration, les événements postérieurs à la sauvegarde ressortent comme effacés : c'est
  attendu.

## Surveillance

À régler avant l'ouverture ([ADR 0057](../../docs/adr/0057-surveillance-cockpit.md)). Tant que ce
n'est pas fait, rien n'est envoyé.

1. **Jeton d'envoi** : console Scaleway, Cockpit, Tokens, dans la région de la bêta. Cocher
   **seulement « Push » pour les journaux**. Le ranger dans Secret Manager (`LUEUR_COCKPIT_TOKEN`).
2. Compléter `LUEUR_COCKPIT_LOGS_URL` (sortie `cockpit_logs_url`) et `LUEUR_KEYS_EXPIRE_ON` dans
   `/opt/lueur/settings.conf`, puis relancer le déploiement.
3. **Alertes**, depuis le poste d'administration, avec une clé d'API temporaire
   (`ObservabilityFullAccess` sur le projet de la bêta), à supprimer ensuite :

   ```bash
   LUEUR_COCKPIT_LOGS_URL=<sortie cockpit_logs_url> bash infra/beta/cockpit/apply.sh
   ```

Suivi : `journalctl -u lueur-watch`. À la réception d'une alerte :

- **« aucun signe de vie »** : l'instance est-elle allumée et joignable ? Sinon, le jeton est-il
  toujours valable ?
- **un nom de tâche** (`backup`, `audit`, `maintenance`, `notifications-dispatch`) :
  `journalctl -u lueur-backup`, `lueur-audit` ou `lueur-internal@<nom>`. Normal sur une instance
  neuve, jusqu'au premier passage.
- **`site`, `certificate`** : `docker ps`, puis les journaux de Caddy et du site.
- **`disk`** : `df -h` et `docker system df`.
- **`keys`** : renouveler les clés, puis changer `LUEUR_KEYS_EXPIRE_ON`.
- **`logs`** : une partie des journaux n'est pas partie ; ils restent sur l'instance.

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
  redémarrage**. Avant l'échéance : supprimer la clé de `lueur-beta-instance` dans la console
  Scaleway et `/etc/lueur/secret-manager-token` sur l'instance, puis relancer `provision-secrets.py`.
  **Pendant l'essai seulement** : ce script vise le projet Supabase d'essai et ne doit plus servir
  après la bascule. Le renouvellement d'alors (clé de lecture et clé SMTP, elle aussi dans Supabase)
  reste à écrire.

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
- [ ] Limite de débit vérifiée **sur l'instance**, depuis deux connexions différentes : une adresse
      bloquée ne doit pas bloquer l'autre
- [ ] Plafond de connexions actif : `systemctl is-active lueur-connlimit`, puis plus de 100 connexions
      ouvertes depuis un poste (déjà testé en CI, sur un réseau simulé)
- [ ] Clé de lecture des secrets : droit suffisant pour lire par nom, expiration, adresse limitée
- [ ] Sauvegardes : première sauvegarde réelle, essai d'effacement refusé avec la clé de l'instance,
      restauration dans un projet vide depuis le vrai bucket
- [ ] Avec la clé du bucket : effacer une version, raccourcir un verrou et agir depuis une autre adresse
      doivent être refusés ; vérifier aussi qu'un fichier remplacé, ou masqué par un marqueur de
      suppression, est signalé par `audit_check.py`, et qu'un nom de 300 caractères ou
      `<nom d'une copie>/x` ne l'arrête pas ;
      essayer aussi un nom contenant un caractère de contrôle (`\x01`), qui pourrait empêcher de lister
      le bucket, donc de copier et de vérifier. **À régler avant `COMPLIANCE`** si c'est le cas
- [ ] Politique de confidentialité : Scaleway comme hébergeur des sauvegardes, et la durée réelle
      (37 jours environ, et non 30)
- [ ] Copie du journal d'audit : première copie réelle et `audit_check.py` ; vérifier en `GOVERNANCE` que l'expiration automatique n'efface pas
      une version encore verrouillée ; puis verrou `COMPLIANCE`
- [ ] Surveillance : tarif vérifié, journaux visibles dans Cockpit, lecture refusée avec le jeton de
      l'instance ; arrêter `lueur-watch.timer` 20 minutes, puis le site 10 minutes : deux emails
- [ ] Réglages Supabase que le script ne contrôle pas : Realtime désactivé, « Enforce SSL » actif, accès
      direct à la base restreint
- [ ] Renouvellement des clés de lecture et SMTP écrit pour le projet réel (`provision-secrets.py` ne
      sert que pour l'essai)
- [ ] Supabase Pro et bascule du nom principal
- [ ] Alpha arrêtée, configuration effacée, secrets renouvelés (ADR 0054, D7)
