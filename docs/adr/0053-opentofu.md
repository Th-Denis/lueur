# 0053. OpenTofu pour décrire l'infrastructure

- Statut : accepté (décision de Thibaut du 2026-12-22). Remplace « Terraform » dans les specs
  (§ 3) et CLAUDE.md. Les ADR antérieurs qui citent Terraform ne sont pas réécrits : y lire
  OpenTofu.
- Date : 2026-12-22

## Contexte

L'infrastructure de la bêta (Scaleway) doit être décrite en code. Les specs citaient Terraform,
mais aucun fichier n'est encore écrit : le choix ne coûte aucune migration.

Le fichier d'état contient les valeurs des ressources gérées, **secrets compris**, en clair par
défaut. Il est gardé dans un stockage distant.

## Décision

L'infrastructure est écrite pour **OpenTofu**, avec le **chiffrement de l'état et des plans**
activé dès le premier fichier, avant toute création de ressource.

- **Chiffrement intégré** : OpenTofu chiffre lui-même l'état et les plans avant de les écrire ; le
  stockage distant ne reçoit que du chiffré. L'édition libre de Terraform ne le propose pas.
- **Licence libre** : MPL 2.0, projet de la Linux Foundation. Terraform est sous BSL depuis 2023.
- **Même langage** et mêmes commandes, `tofu` remplaçant `terraform`.

## Conséquences

- **La clé de chiffrement est un secret critique** : sans elle, l'état est illisible. Son
  emplacement et sa sauvegarde, hors de l'instance et du dépôt, sont à décider avec l'architecture
  de la bêta. Le chiffrement ne remplace pas la sauvegarde de l'état (versions du bucket).
- **À vérifier avant le premier usage** : le verrouillage de l'état (`use_lockfile`) demande un
  stockage qui gère les écritures conditionnelles (`If-None-Match`) ; ce n'est pas confirmé pour
  Scaleway Object Storage. À tester sur un bucket d'essai.
- **Condition avant toute commande `tofu`** : les garde-fous de `.claude/` ne demandent une
  confirmation que pour `terraform apply` et `terraform destroy`. Ils doivent d'abord couvrir
  `tofu` (modification soumise à l'accord de Thibaut).
- Les deux outils divergent sur leurs fonctions récentes : en cas de doute, la documentation
  d'OpenTofu fait foi.

## Références

- Chiffrement de l'état : <https://opentofu.org/docs/language/state/encryption/>
- Stockage S3 et verrouillage : <https://opentofu.org/docs/language/settings/backends/s3/>
