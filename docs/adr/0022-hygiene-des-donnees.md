# 0022. Hygiène des données : purges planifiées et nettoyage du stockage (étape 8a)

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30

## Contexte

Étape 8 des specs : « durcissement ». Les étapes précédentes ont reporté ici, faute de tâche
planifiée :

- les purges déjà écrites en base : `private.purge_audit_log`, `purge_auth_attempts`,
  `purge_released_pseudos` (ADR 0008), `purge_contact_invitations` et
  `purge_contact_invitation_cooldowns` (ADR 0013) ;
- la suppression définitive des calendriers supprimés logiquement (ADR 0015, 0016) et des items
  restés `pending` (envoi abandonné, ADR 0015, 0017) ;
- le rattrapage des purges de fichiers manquées (`media_purge_failed`, ADR 0017) : fichiers
  chiffrés d'une révision remplacée, d'un item retiré ou d'un calendrier supprimé ;
- un compteur par compte des dépôts de fichiers (relecture 5c-2, N2 ; ADR 0017).

L'étape 7b-1 (ADR 0020) a posé le modèle d'une tâche planifiée : une route interne protégée par
un secret, appelée par le déclencheur cron de l'hébergeur.

L'étape 8 est découpée : **8a** (cette décision) : hygiène des données ; **8b** : emails et
récupération (plafond commun des alertes, envoi différé des invitations, points de l'ADR 0011) ;
**8c** : supervision et réponse aux incidents ; **8d** : scan ZAP, tests de charge et revue de
sécurité globale (changements de CI soumis à l'accord de Thibaut).

## Décision

### D1. Une route interne de maintenance, comme celle des notifications

- `POST /api/internal/maintenance`, même protection que la route des notifications (ADR 0020,
  D1) : `Authorization: Bearer` avec le même secret, comparé à temps constant ; tout refus et
  toute autre méthode donnent le même 404 vide, signalé sans détail. Une seule variable de
  secret pour les deux routes internes : elles ont le même appelant (le planificateur) et le même
  niveau de confiance ; la variable garde son nom de 7b-1.
- Appelée **une fois par heure** par le déclencheur cron de Scaleway (Terraform, étape 9).
- Réponse : des compteurs seulement (`{ rows, files, failed }`).

### D2. Purges de lignes, en base

Une fonction `service_role` exécute, dans l'ordre, les purges existantes, puis :

- **calendriers supprimés depuis plus de 24 h** : suppression définitive de la ligne (cascade :
  destinataires, items, clés). Pourquoi 24 h et non immédiatement : la suppression logique
  ferme déjà tout accès ; un délai court laisse une marge à une tâche en cours, sans garder plus
  longtemps des copies scellées dont personne n'a plus besoin. Il n'existe aucune restauration.
- **items en attente (`pending`) depuis plus de 24 h** (`updated_at`, pas `created_at`) : envoi
  abandonné, suppression de la ligne (cascade : clés). Un envoi réel dure quelques secondes.
  Pourquoi `updated_at` : un remplacement repasse un item ancien en attente sans toucher
  `created_at` ; avec `created_at`, le remplacement en cours d'un item créé il y a une semaine
  serait supprimé aussitôt.
- Par lots (50 calendriers, 1 000 items par appel) ; un verrou consultatif empêche deux passages
  simultanés (le second ne fait rien). Les lignes cascadées ne sont pas comptées.

### D3. Nettoyage du stockage : les fichiers sans item

- Est **orphelin** tout objet du bucket `item-media` dont le chemin
  (`{calendrier}/{item}/{révision}/{rôle}`) ne correspond pas à la révision actuelle d'un item
  existant, et créé depuis plus d'une heure (marge pour un dépôt en cours).
- La base liste les orphelins par lots (500 au plus) ; le serveur les supprime par l'API de
  stockage (`service_role`), qui retire aussi leur ligne de `storage.objects`. Rien n'est jamais
  supprimé sans que la base l'ait désigné ; une erreur laisse le fichier pour le passage suivant.
- Ce nettoyage rattrape à la fois les purges manquées (`media_purge_failed`), les items
  supprimés (D2) et les révisions remplacées.

### D4. Compteur par compte des dépôts

- Nouvelle opération de compteur `media_upload`, **par compte**, consommée par la route de dépôt
  avant l'écriture : 800 fichiers par 24 h (300 photos et leurs miniatures, le plafond quotidien
  des créations d'items, plus 200 de marge pour les reprises : les dépôts refusés sont comptés,
  contre le sondage et la relance automatisée ; relecture 8a, N3), verrou de 24 h au-delà. Ordre :
  l'IP d'abord ; une IP verrouillée ne consomme pas le budget du compte. Le compteur par IP
  existant reste en place.

## Alternatives écartées

- **pg_cron** : même raison qu'en 7b-1 (extension propre à l'hébergement, tâche de stockage
  impossible depuis la base).
- **Supprimer les fichiers depuis la base** (`storage.objects` directement) : laisserait les
  fichiers sur le disque du service de stockage ; seule l'API de stockage les efface vraiment.
- **Purge immédiate des calendriers supprimés** : aucune marge pour une tâche en cours.

## Conséquences

- Variables : aucune nouvelle (le secret des routes internes est celui de 7b-1).
- Un calendrier supprimé disparaît de la base dans les 25 heures et ses fichiers dans l'heure
  suivante. Une sauvegarde de la base peut les garder plus longtemps (chiffrés), selon sa durée
  de conservation, à fixer à l'étape 9.
- La politique de confidentialité devra citer ces durées (étape 9).
- Les destinataires perdent définitivement les photos d'un calendrier supprimé, même déjà vues :
  le gel d'une photo interdit sa modification ou son retrait, pas la suppression du calendrier
  entier (ADR 0015, N7 ; ADR 0018), conformément au droit à l'effacement (specs 8 bis).

## Limites assumées (relecture de sécurité 8a)

- **Identifiant d'item réutilisé (N1)** : l'identifiant d'un item est choisi par le navigateur ;
  après la purge d'un item abandonné ou d'un calendrier, il redevient libre. Si le propriétaire le
  réutilise pendant qu'un passage supprime les anciens fichiers, son nouveau dépôt peut échouer
  (409) ou être effacé. Le cas ne concerne que le propriétaire, sans gain pour un tiers ; le
  destinataire vérifie l'empreinte avant de déchiffrer. Refuser en base un UUID v7 ancien a été
  écarté : l'horloge des appareils n'est pas fiable (règle « jamais l'heure de l'appareil »).
- **Un seul secret pour les deux routes internes** : la variable garde son nom de 7b-1
  (`LUEUR_NOTIFICATION_DISPATCH_SECRET`) ; sa double portée est documentée (README, SECURITY.md)
  pour qu'une rotation pense aux deux déclencheurs. Un renommage pourra accompagner le Terraform
  de l'étape 9.
- **Échecs permanents** : plus de 500 fichiers impossibles à supprimer bloqueraient la suite du
  nettoyage ; chaque passage le signale (`media_cleanup_failed`), et le nombre d'objets
  réellement supprimés est celui que renvoie le stockage (N5).
