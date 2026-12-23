# 0055. Sauvegardes chiffrées de la bêta, avec age

- Statut : accepté (décision de Thibaut du 2026-12-23 : « Oui, je valide age pour les
  sauvegardes »). Complète l'ADR 0054 (D4 et D5). Exception à la règle 2 de CLAUDE.md
  (« uniquement libsodium via packages/crypto »), **limitée aux sauvegardes**.
- Date : 2026-12-23

## Contexte

Une sauvegarde hors de Supabase, chiffrée et dont la restauration est testée, est une condition
d'ouverture de la bêta. Elle contient des données que le serveur connaît en clair (emails, liens
entre personnes, dates) et des contenus qu'il ne connaît pas (photos, légendes, clés privées,
chiffrés par les appareils). Elle est faite par l'instance, seule machine allumée la nuit, qu'il
faut supposer volable.

## Décision

### D1. L'instance chiffre et ne peut pas relire

- L'export est chiffré par [age](https://age-encryption.org/v1) avec une clé **publique**. La clé
  privée ne vient jamais sur l'instance : Thibaut la garde dans son gestionnaire de mots de passe,
  avec une copie hors ligne. **Perdue, les sauvegardes sont illisibles.**
- Pourquoi age et pas libsodium : `packages/crypto` chiffre des contenus de taille bornée, dans
  Node ou un navigateur. Ici il faut chiffrer un flux à côté de `pg_dump`, et pouvoir le relire
  dans plusieurs années sans le code de Lueur. L'écrire nous-mêmes serait la « primitive maison »
  que la règle 2 interdit. age est un format public et spécifié, aux primitives proches des nôtres
  (X25519, ChaCha20-Poly1305).
- L'exception ne s'étend à rien d'autre : aucun contenu d'utilisateur n'est chiffré par age **à la
  place** du chiffrement de bout en bout.

### D2. Contenu

- **Base, chaque nuit, en entier** : données de `public`, `private`, `audit`, `auth` et `storage`.
  Le schéma vient des migrations ; leur dernière version figure dans le nom du fichier.
- **Exclus** : sessions, tables de jetons, états passagers d'Auth, son journal interne (adresses IP), le coffre
  (`vault`). Les secrets du coffre et des Edge Functions sont à ressaisir après une restauration.
- **Ce qu'une sauvegarde volée ET déchiffrée livrerait** : emails, liens entre personnes, dates,
  empreintes de mots de passe, secrets des applications de double authentification, jetons
  de confirmation ou de récupération en attente. Pas les photos,
  les légendes ni les clés privées, chiffrées par les appareils.
- **Fichiers** : les enveloppes déjà chiffrées par les appareils, copiées telles quelles. Seules
  celles qui manquent sont envoyées ; chacune est renvoyée tous les 15 jours, car une copie expire
  à 30 jours. Leurs noms, des identifiants aléatoires, sont visibles dans le bucket.

### D3. Rien en clair sur le disque

`pg_dump`, la compression et age s'enchaînent dans un conteneur en lecture seule. Le disque et le
bucket ne reçoivent que du chiffré, les journaux que des nombres. La connexion à la base vérifie le
certificat du serveur.

### D4. Droits

- **Compte de base `lueur_backup`** : lecture seule, avec `BYPASSRLS`, sans quoi des lignes
  manqueraient sans erreur. Son mot de passe ouvre toute la base en lecture, `auth` compris : c'est
  plus que la clé `service_role` déjà présente sur l'instance.
- **Clé du bucket** : la sienne, distincte de celle qui lit les secrets du site. Elle lit et ajoute,
  sans pouvoir effacer ni changer les règles.
- **Projet Scaleway distinct** pour les buckets : ces droits portent sur un projet entier, et
  l'état d'OpenTofu se trouve dans celui de l'instance.
- **Limite** : ajouter permet aussi de remplacer. L'ancienne version est alors gardée 7 jours, pas 30.
  Une instance piratée qui remplacerait tout, ou qui chiffrerait avec une autre clé, doit donc être
  repérée en moins de 7 jours : d'où une vérification hebdomadaire depuis un poste d'administration
  (`restore.py --check`), qui compare aussi le nom et la date de dépôt de toutes les sauvegardes de
  la base. Une alerte sur les anciennes versions de `db/` est une **condition d'ouverture** : sept
  jours entre deux vérifications ne laissent aucune marge. Les fichiers remplacés, eux, ne sont vus
  qu'à la restauration, par leur empreinte, car leur renvoi tous les 15 jours crée des versions
  légitimes.
- Les droits de l'instance ne valent que depuis son adresse.

### D5. Restauration

- `restore.py`, dans la **même image**, lancée depuis un poste d'administration, vers un projet
  Supabase vide, désigné une seule fois et confirmé à la main.
- **Une sauvegarde n'est pas digne de confiance** : la clé publique suffit pour en fabriquer une, et
  psql sait lancer des commandes. Le contenu est donc lu en entier avant psql, et comparé à une liste
  fermée de lignes ; tout le reste est refusé. Cette lecture détecte aussi une coupure, qu'age ne
  signale qu'à la fin.
- Restauration en une transaction, puis comparaison des nombres de lignes, recherche de références
  orphelines, et contrôle de l'empreinte signée de chaque fichier. Chacun devra se reconnecter.
- `infra/beta/backup/test/backup.sh` rejoue l'ensemble et compare chaque table et chaque fichier.

## Alternatives écartées

- **Sauvegardes de Supabase seules** : 7 jours, chez le même fournisseur, sans les fichiers.
- **GnuPG** : gestion de clés plus lourde, pour le même besoin.
- **Chiffrement par Scaleway** : la clé serait chez l'hébergeur de la copie.
- **Outil complet (restic, borg)** : leur clé, présente sur l'instance, permet de tout relire.

## Conséquences

- Perte maximale : une journée environ. Une donnée effacée du site disparaît des copies au bout de
  37 jours environ après leur dernier envoi.
- **Une restauration fait revenir les comptes et photos supprimés depuis la sauvegarde.** Il faut
  refaire ces suppressions avant de rouvrir le site.
- age et rclone sont figés par empreinte. Python vient du dépôt signé de la version d'Alpine figée
  avec l'image PostgreSQL : il en suit les correctifs.
- Une nouvelle version majeure de `pg_dump` peut écrire une ligne inconnue de `restore.py`, qui
  refuserait alors la sauvegarde : l'essai et la vérification hebdomadaire le montrent.
- Restent à faire sur le vrai bucket : verrou, droits réels, première restauration. Restent aussi
  une alerte si aucune sauvegarde n'a réussi depuis 26 heures, et la mention de la durée de
  conservation dans la politique de confidentialité.
