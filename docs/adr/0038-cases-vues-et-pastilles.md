# 0038. Cases déjà vues en base, pastilles « à voir » et actualisation en arrière-plan

- Statut : accepté (demande de Thibaut du 2026-12-05 ; plan validé le jour même ; état « vu » en
  base choisi par Thibaut le 2026-12-05 ; détails décidés par Claude). **Remplace la décision D3 de
  l'ADR 0019** sur un point : « déjà découverte » n'est plus mémorisé sur l'appareil seulement.
- Date : 2026-12-05

## Contexte

Thibaut veut voir d'un coup d'œil ce qu'il a déjà regardé et s'il y a de nouvelles photos à voir :
des pastilles sur les cases des calendriers reçus, une pastille sur l'onglet « Reçus », et une app
qui se met à jour seule, en temps quasi réel, quand elle est ouverte.

Jusqu'ici, une case reçue n'avait que deux états visibles : fermée (cadenas) ou ouverte. L'ADR 0019
(D3) mémorisait « déjà découverte » **sur l'appareil seulement** (`lueur:item-seen:v1` dans le
`localStorage`), pour ne rien apprendre de plus au serveur que la livraison qu'il voit déjà. Effet
de bord : une photo vue sur le téléphone restait « à découvrir » sur l'ordinateur, et une pastille
fondée sur cet état aurait différé d'un appareil à l'autre.

Thibaut a choisi, en connaissance de cause, un état partagé entre ses appareils, donc en base.

## Décision

### D1. Une table `public.item_views`, sans accusé de lecture

- Une ligne par destinataire et par item déjà vu, **sans date** (minimisation : le serveur n'a pas
  besoin de savoir quand).
- Une case est « vue » dès que sa photo ou sa vidéo a été affichée dans la visionneuse (le moment où
  l'ADR 0019 retenait « découverte »).
- Lecture : chaque compte ne lit que **ses propres** lignes (RLS), depuis un appareil vérifié.
  **Ni l'expéditeur, ni un autre destinataire, ni `anon`** ne peuvent les lire : aucun accusé de
  lecture, conformément aux specs (7 bis, métadonnées).
- Écriture : uniquement par `public.mark_items_seen` (service_role, appelée par une action serveur
  sous la session du compte), qui n'accepte que des items **ouverts pour lui**
  (`private.can_access_item`) dont il n'est pas l'expéditeur. Les autres identifiants sont ignorés
  en silence (aucun oracle).
- Ce que le serveur apprend de plus : qu'un destinataire a affiché un item qu'il a déjà téléchargé
  (la livraison était déjà connue de `authorize_item_delivery`). L'expéditeur ne le voit jamais,
  mais l'**opérateur** de Lueur (accès direct à la base, sauvegardes) peut reconstituer qui a vu
  quoi, sans date. Accepté par Thibaut ; écrit dans SECURITY.md.
- La base est la **seule source** : le `localStorage` de l'ADR 0019 n'est plus lu ni écrit (ses
  anciennes entrées restent effacées par l'option « appareil partagé »). Pourquoi : la base efface
  volontairement des vues (média remplacé, destinataire retiré) ; un cache local qui les
  réécrirait marquerait « vu » un média jamais affiché (relecture de sécurité, N5). Conséquence
  acceptée : les photos vues avant cette décision réapparaissent une fois « à voir ».
- L'action serveur est limitée par un compteur dédié `item_view`, **par compte** (600 par heure ;
  relecture de sécurité, N1, ASVS V11.1.4), distinct de `calendar_change` pour ne pas gêner les
  autres écritures. Le client `service_role` n'est créé que pour cette action, jamais pour les
  lectures des pages (N3).

### D2. Trois états de case, pastilles sans chiffre

- **Fermée** : cadenas (inchangé).
- **À voir** : ouverte pour ce compte mais pas encore vue : une pastille ressort sur la case du
  mois, sur la puce du calendrier (filtres de « Reçus ») et sur le calendrier dans la liste de
  « Mes calendriers ».
- **Vue** : apparence ouverte, plus discrète.
- Pastilles **sans chiffre**, comme celle de l'icône (ADR 0030, D1). Le nom accessible dit
  l'état en toutes lettres (« 1 photo à voir »).
- `public.received_unseen_calendars()` donne les calendriers reçus qui ont au moins une case à
  voir : une seule lecture pour toutes les pastilles par calendrier.

### D3. Pastille de l'onglet « Reçus » et actualisation en arrière-plan (PR 2)

- Pastille sur l'onglet « Reçus » dès qu'au moins une case est à voir.
- Quand l'app est **visible** seulement : une vérification légère toutes les 60 secondes, une au
  retour dans l'app (`visibilitychange`), et une juste après l'heure d'ouverture de la prochaine
  case connue. La page n'est rechargée (`router.refresh`) que si quelque chose a changé.
- C'est toujours le serveur qui décide qu'une case est ouverte (règle 3) : l'heure de l'appareil
  ne sert qu'à choisir **quand** redemander.
- La pastille de l'icône de l'app installée (ADR 0030) est retirée quand il ne reste rien à voir.
- Mise en œuvre (PR 2) :
  - une seule lecture, `public.received_status()` (sous RLS, appareil vérifié) : calendriers à voir,
    deux compteurs (items ouverts, items prêts) qui ne servent qu'à détecter un changement, et le
    délai en secondes avant la prochaine ouverture **si elle a lieu dans l'heure** (sinon rien) ;
  - lue d'abord par la mise en page des pages connectées, sous un `Suspense` (la page n'attend
    pas), puis par l'action serveur `readReceivedStatusAction`, sans entrée, réponse fermée ;
  - le navigateur ne garde qu'une signature de cet état et ne recharge la page que si elle change ;
  - une case vue et enregistrée émet l'événement de fenêtre `lueur:received-changed` : la pastille
    de l'onglet redemande l'état et s'éteint environ 1,5 s après la dernière case à voir affichée ;
  - aucun compteur de tentatives : c'est une lecture sous le JWT, comme une page, bornée par le
    client à une par minute, plus la prochaine ouverture connue, le retour dans l'app et une
    vérification 1,5 s après une case vue (ces deux dernières jamais à moins de 5 s de la
    précédente).

## Alternatives écartées

- **État sur l'appareil seulement** (ADR 0019, D3, recommandé par Claude) : aucune métadonnée de
  plus pour le serveur, mais des pastilles différentes d'un appareil à l'autre. Écarté par
  Thibaut.
- **Date de vue en base** : inutile à l'affichage, et une trace de plus.
- **Pastille avec le nombre de cases** : même raison que l'ADR 0030 (le nombre est une information
  sur le contenu) ; un point suffit.
- **Mise à jour en direct (Supabase Realtime)** : une connexion permanente de plus, une surface
  d'autorisation de plus, et une dépendance au service Realtime pour l'auto-hébergement ; une
  vérification par minute suffit au besoin (« temps quasi réel »).

## Conséquences

- Migration `20261214090000_item_views` (table, RLS, `mark_items_seen`,
  `received_unseen_calendars`), son retour arrière et ses tests pgTAP (049) ; docs/DATA_MODEL.md.
- Action serveur `markItemsSeenAction` validée par Zod (règle 13), compteur `item_view`, refus
  fermé et sans détail. `seen-items.ts` ne garde que le contrat de la mémoire et le préfixe des
  anciennes entrées.
- PR 1 : D1 et D2. PR 2 : D3.
- PR 2 : migration `20261215090000_received_status` (deux fonctions de lecture, aucune table), son
  retour arrière et ses tests pgTAP (050, liste blanche de 008 mise à jour) ; docs/DATA_MODEL.md.
- Relecture de sécurité de la PR 2, constats retenus :
  - **N1** : `next_reveal_in_seconds` compte toute case prête, que la clé du destinataire existe
    ou non : filtrer sur sa clé lui apprendrait, avant l'ouverture, si l'expéditeur l'a déjà
    enveloppée pour lui. Au pire, un réveil inutile.
  - **N2** : pas de limite de débit ni de `statement_timeout` propre à cette lecture. Le sujet est
    transverse à toutes les lectures authentifiées (pages comprises) et laissé à un chantier
    séparé ; limite connue, écrite dans SECURITY.md. Traité par
    l'[ADR 0039](0039-anti-automatisation-lectures.md) (délais des rôles d'API fixés par
    migration, limite de débit au proxy à venir).
  - **N3** : chaque échec de lecture émet un événement technique (`calendar_store_unavailable`),
    sans aucune donnée ; accepté.
- La suppression d'un compte ou d'un item efface ses lignes (cascade). Minimisation, ajoutée à la
  conception de la base : les vues d'un destinataire retiré d'un calendrier sont effacées avec ses
  clés (`private.calendar_recipients_remove_item_keys`), et celles d'un item dont la révision change
  aussi (trigger `remove_views_on_replace`) : un média remplacé redevient « à voir ». Un
  destinataire retiré puis réinvité retrouve donc ses cases ouvertes comme « à voir ».
- `received_unseen_calendars` écarte d'abord les items dont `reveal_local` dépasse l'heure UTC du
  serveur de plus d'un jour (aucun fuseau n'est en avance de 24 h) : simple préfiltre de
  performance, la décision d'ouverture restant `can_access_item` (environ 6 ms en local pour
  50 calendriers de 200 items).
- Retour arrière sans garde : perdre ces lignes ne fait que réafficher des pastilles.
