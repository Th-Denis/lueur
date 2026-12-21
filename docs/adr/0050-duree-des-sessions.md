# 0050. Durée des sessions : 30 jours d'inactivité, 90 jours au plus, imposés en base

- Statut : accepté (lot B de la grille ASVS 5.0 niveau 2, demandé par Thibaut le 2026-12-21 ;
  durées proposées par la grille, puis **validées par Thibaut le 2026-12-21** après discussion des
  recommandations NIST 800-63B ; un verrouillage local de l'app, code ou biométrie, est préféré à
  des sessions plus courtes, à étudier avec l'étape mobile).
  Complète l'ADR 0008 (N4 : « à revoir si Lueur active ces réglages ») et l'ADR 0022 (purges).
- Date : 2026-12-21

## Contexte

La grille ASVS ([docs/securite/asvs.md](../securite/asvs.md)) classe 7.1.1, 7.3.1 et 7.3.2 en
« Non conforme » : seule la durée du JWT est fixée (15 minutes). Le jeton de rafraîchissement
tourne à chaque renouvellement et **ne meurt jamais** : une session ouverte une fois reste valable
indéfiniment, sur un appareil perdu, vendu ou partagé, tant que personne ne la révoque.

GoTrue sait borner les sessions (`sessions.timebox` et `sessions.inactivity_timeout`), mais :

- sur Supabase Cloud, ce réglage relève d'une offre payante ;
- CLAUDE.md interdit toute fonctionnalité propre au cloud Supabase : la règle doit tenir aussi sur
  l'instance auto-hébergée prévue après la bêta, sans dépendre d'une offre.

Le coût d'une expiration pour l'utilisateur est faible : sur un navigateur qui a gardé ses clés,
la reconnexion revérifie l'appareil sans rien demander d'autre que le mot de passe (et le code si
la MFA est active ; ADR 0011, défi signé avec le coffre local).

## Décision

### D1. Deux durées

- **Inactivité : 30 jours** sans renouvellement du jeton (aucune utilisation de l'application).
  Un calendrier de l'Avent s'ouvre chaque jour : la règle ne gêne pas l'usage visé ; un destinataire
  qui revient après un mois se reconnecte une fois. L'activité est le renouvellement du jeton, pas
  un geste de l'utilisateur : un onglet resté ouvert qui interroge le serveur (pastille des
  calendriers reçus) garde la session vivante ; un poste partagé laissé ouvert n'expire alors
  qu'au bout de 90 jours (relecture de sécurité, N7). La déconnexion « appareil partagé » reste le
  bon geste sur un poste partagé.
- **Durée maximale : 90 jours** depuis l'ouverture de la session, même utilisée chaque jour.
  Pourquoi pas moins : chaque reconnexion d'un appareil sans coffre (iPhone qui a vidé le stockage
  du site) demande la phrase, la passkey ou le kit de secours ; un trimestre limite cette friction.
- Écart assumé par rapport à NIST 800-63B (AAL2 : 30 minutes d'inactivité, 12 heures au plus) :
  Lueur protège les photos par le chiffrement de bout en bout et l'appareil vérifié, pas par la
  session seule ; les opérations sensibles (révocation d'un autre appareil, MFA, suppression du
  compte) exigent déjà une authentification de moins de 10 minutes (ADR 0010, 0012, 0049).

### D2. Le contrôle d'accès refuse une session échue

`private.current_session_is_active_device()`, qui garde la RLS de toutes les données sensibles,
et sa jumelle des actions serveur `private.session_has_verified_device()` (dont la livraison des
fichiers, `authorize_item_delivery`), refusent en plus une session ouverte depuis 90 jours ou plus, ou sans
activité depuis 30 jours ou plus (`auth.sessions.refreshed_at`, à défaut `updated_at` puis
`created_at`). Les durées sont écrites une seule fois en base et réutilisées par la purge.

Pourquoi le contrôle seul ne suffit pas pour l'inactivité : un renouvellement du jeton remet
`refreshed_at` à l'heure courante ; une session inactive depuis 40 jours redeviendrait « active »
dès son premier renouvellement. Seule la suppression de la session l'en empêche (D3).

### D3. La purge horaire supprime les sessions échues

`private.purge_expired_sessions()`, appelée par `public.run_maintenance_purges()` (ADR 0022),
supprime de `auth.sessions` les sessions échues, par lots. La cascade de GoTrue supprime leurs
jetons de rafraîchissement : le renouvellement suivant échoue et le site renvoie vers la connexion.
Les appareils liés sont détachés (`session_id` à NULL, ADR 0008) ; une reconnexion crée un nouvel
appareil, revérifié par le coffre local.

**Marge de deux heures** : la purge supprime une session deux heures avant que le contrôle D2 ne
la refuse. Pourquoi : le site ne renvoie vers la connexion que si GoTrue refuse la session ; sans
marge, la RLS refuserait une session que GoTrue garde encore jusqu'au passage suivant, et
l'utilisateur verrait une erreur au lieu de la page de connexion. Pourquoi deux heures et non
l'intervalle de la tâche (une heure) : le minuteur glisse (précision de systemd, durée des purges
qui passent avant, arriéré de plus de 1 000 sessions), et une session inactive manquée d'un passage
peut être « ressuscitée » par un renouvellement (relecture de sécurité, N2). Durées effectives :
entre 30 jours moins deux heures et 30 jours d'inactivité ; entre 90 jours moins deux heures et
90 jours au plus.

**Purge isolée** : un échec de la purge des sessions (droit manquant, interblocage avec un
renouvellement de GoTrue) n'annule pas les autres purges de la tâche ; son compteur revient à NULL
et la route de maintenance signale la panne (relecture de sécurité, N3).

## Alternatives écartées

- **Réglage `sessions` de GoTrue** : option payante sur Supabase Cloud et propre à son offre.
  Il reste possible de l'activer en plus sur l'instance auto-hébergée, sans rien changer ici.
- **Contrôle dans le proxy du site** (refuser de renouveler un jeton trop ancien) : un jeton de
  rafraîchissement volé s'utilise directement auprès de GoTrue, sans passer par le site ; seule la
  base fait foi.
- **Durées plus courtes** (7 jours d'inactivité) : chaque expiration sur un appareil sans coffre
  pousse vers la phrase de récupération, que beaucoup n'ont pas sous la main ; le bénéfice ne
  compense pas le risque de perte d'accès.

## Conséquences

- Changement d'une fonction utilisée par la RLS de toutes les données sensibles : signalé dans la
  PR (règle 6). Sa sémantique est inchangée par ailleurs.
- Hypothèse sur Supabase Cloud, à vérifier en lecture seule avant le déploiement :
  `has_table_privilege('postgres', 'auth.sessions', 'delete')` (même vérification que l'ADR 0049).
  Sans ce droit, la purge échoue et la tâche de maintenance le signale ; le contrôle D2 continue
  de refuser les sessions échues. Deux autres hypothèses, constatées sur GoTrue local et à
  vérifier de même : aucune session n'a `created_at` à NULL (une session sans aucune date n'a
  pas d'échéance calculable), et GoTrue écrit `refreshed_at` (colonne sans fuseau) en UTC.
- Si la tâche de maintenance s'arrête, la durée maximale reste imposée par les deux portes de D2
  (RLS et actions serveur sur les données sensibles), mais l'inactivité ne l'est plus (D2,
  pourquoi), et les fonctions annexes ci-dessous ne sont plus bornées que par le JWT. Aucune
  alerte automatique ne signale aujourd'hui l'arrêt de la tâche
  (`journalctl -u 'lueur-internal@*'`, docs/securite/incident.md) : limite assumée, comme pour
  les autres purges de l'ADR 0022.
- Les autres fonctions liées à une session (transferts entre appareils de l'ADR 0047,
  `mark_device_verified`, `record_session_reauthentication`, amorçage des clés) ne lisent que
  `not_after` : une session échue n'y est arrêtée que par la purge (avec sa marge) et par la durée
  du JWT (15 minutes). Elles n'ouvrent aucune donnée en clair sans l'une des deux portes de D2 ;
  le pire cas (purge en panne, jeton de rafraîchissement volé d'une session de plus de 90 jours)
  est d'obtenir une sauvegarde de clés chiffrée (Argon2id et phrase, ou passkey), comme avant
  cette décision. Suite prévue : un prédicat unique de session vivante, utilisé par ces fonctions
  (relecture de sécurité, N1).
- Les abonnements push sont rattachés au compte, pas à la session : un navigateur dont la session
  est purgée continue de recevoir les notifications du compte, sans contenu (règle 10), comme
  après une révocation d'appareil aujourd'hui ; un clic mène à la connexion. Il révèle seulement
  l'activité du compte (métadonnées) et ne se retire qu'en se reconnectant. Suite prévue :
  rattacher l'abonnement à l'appareil et le retirer quand l'appareil est détaché ou révoqué
  (relecture de sécurité, N4).
- Chaque session purgée produit, au premier chargement de page qui suit, un avertissement
  technique `auth_provider_error` (GoTrue répond `session_not_found`), comme après une déconnexion
  à distance : il n'indique pas une panne de GoTrue.
- La grille ASVS passe 7.1.1, 7.3.1 et 7.3.2 à « Conforme ».
