# 0036. Réactions sur une photo reçue : emoji et mot, lisibles du seul expéditeur

- Statut : accepté (demande de Thibaut du 2026-12-03 ; plan validé le jour même, détails décidés par
  Claude)
- Date : 2026-12-03

## Contexte

Thibaut veut qu'un destinataire puisse laisser un emoji ou un commentaire sur une photo reçue, et
que le propriétaire du calendrier les voie.

Contraintes :

- Règle 1 : un commentaire est aussi privé qu'une légende. Un emoji aussi : « 😢 » sur une photo
  en dit long. Le serveur ne doit lire ni l'un ni l'autre.
- Règle 3 : on ne réagit qu'à une photo déjà ouverte pour soi (`can_access_item`).
- Règle 10 : aucune notification ne porte de contenu.
- Les destinataires d'un même calendrier ne se voient pas entre eux (RLS de 5b) : ils ne doivent
  pas voir les réactions des autres non plus.
- En V1, l'expéditeur d'un item est le propriétaire du calendrier (`items.sender_id`).

## Décision

### D1. Une réaction par destinataire et par photo

- Une réaction porte un emoji (facultatif) et un mot (facultatif, 500 caractères au plus) ; au
  moins l'un des deux.
- Le destinataire la modifie ou la retire à volonté. Il n'y a ni fil de discussion ni réponse du
  propriétaire en V1.
- Les emojis proposés sont une courte palette (❤️ 😂 😮 🥹 👏 🔥), validée par Zod côté client et
  côté serveur d'application (règle 13). Le format chiffré accepte tout emoji court : la palette
  peut évoluer sans changer de format.

### D2. Chiffrement : deux scellés et une signature de l'auteur

Module `packages/crypto/src/item-reaction.ts`, calqué sur le titre d'un calendrier (ADR 0015) :

1. Le contenu est rempli à **2 048 octets fixes** : version (1 octet), longueur de l'emoji
   (1 octet), emoji en UTF-8 (32 octets au plus), longueur du mot (2 octets), mot en UTF-8, zéros.
   Pourquoi : un scellé de taille variable révélerait au serveur la longueur du mot.
2. Deux `crypto_box_seal` de ce bloc, de 2 048 + 48 = 2 096 octets chacun :
   - un pour la clé publique X25519 de l'**expéditeur** de l'item ;
   - un pour l'**auteur** lui-même, pour qu'il relise et modifie sa réaction depuis n'importe
     lequel de ses appareils.
3. Une signature Ed25519 de l'**auteur** sur un message canonique : domaine
   `lueur/item-reaction/v1`, item, révision de la photo (4 octets), expéditeur, auteur, révision
   de la réaction (4 octets), empreintes BLAKE2b-256 des deux scellés.
   Pourquoi : un scellé n'authentifie pas son auteur. Sans signature, le serveur pourrait fabriquer
   une réaction au nom d'un destinataire, ou déplacer une réaction d'une photo à une autre. La
   révision de la photo (signée par l'expéditeur, vérifiée par le destinataire) empêche de
   présenter une réaction sur une photo remplacée depuis (relecture de sécurité, N1).
4. La révision croît de 1 à chaque modification et la base exige exactement la suivante.
   L'ouverture vérifie la révision signée : un serveur ne peut pas servir une ancienne version
   en la faisant passer pour la dernière sans que la révision affichée le trahisse.
5. Retirer une réaction laisse une **tombe** : la ligne garde sa révision (N + 1) et une
   signature de l'auteur sur un message de retrait (domaine `lueur/item-reaction-removal/v1`,
   item, révision de la photo, expéditeur, auteur, révision), sans scellé. Pourquoi
   (relecture de sécurité, B1) : si la ligne disparaissait, la révision repartirait à 1 et un
   serveur malveillant pourrait resservir une ancienne réaction signée, ou une réaction retirée.
   Avec la tombe, la révision ne redescend jamais ; une nouvelle réaction prend N + 2.
6. Chaque navigateur retient la plus haute révision vue (réaction ou tombe) par (photo, révision
   de la photo, auteur), sous la clé `item@itemRevision/author`, dans `localStorage` (même
   mécanisme que les titres, ADR 0016) : une révision plus ancienne est refusée.

À l'ouverture, l'ordre est imposé : paramètres, signature (clé de l'auteur, connue par les contacts
vérifiés de l'étape 4), contexte attendu, ouverture du scellé, contrôle strict du remplissage.

Pourquoi pas la clé de l'item : tous les destinataires d'une photo partagent la clé de son contenu.
Une réaction chiffrée avec elle serait lisible de tous les destinataires si la RLS cédait.

### D3. Base de données

Table `public.item_reactions`, une ligne par (item, auteur) :

- `item_id` et `author_id`, clé primaire composite ; `revision`, `sealed_for_sender`,
  `sealed_for_author`, `author_signature`, `created_at`, `updated_at`. Ni calendrier ni
  expéditeur recopiés : ils se déduisent de l'item (3NF).
- Lecture (RLS, appareil vérifié) : l'auteur lit ses propres réactions ; l'expéditeur lit les
  réactions de ses items. Un destinataire ne lit jamais celles des autres.
- Écriture par deux fonctions `service_role`, appelées par les actions serveur :
  - `public.set_item_reaction` : session liée à un appareil vérifié, `can_access_item` vrai pour
    l'auteur, auteur différent de l'expéditeur, révision suivante exacte, tailles exactes ;
  - `public.delete_item_reaction` : remplace la réaction de l'auteur par sa tombe signée
    (scellés à NULL, révision suivante exacte). « Rien à retirer » ne se distingue pas d'une
    photo inaccessible (pas d'oracle).
  - Un CHECK impose que les deux scellés soient présents ensemble ou absents ensemble.
- Les réactions d'un destinataire retiré d'un calendrier, tombes comprises, sont supprimées
  physiquement avec ses clés (trigger existant `remove_item_keys` étendu). Elles disparaissent
  avec l'item ou le compte (cascade).
- Elles disparaissent aussi quand la photo est remplacée (trigger `remove_reactions_on_replace`
  sur `items`, à chaque changement de révision), tombes comprises. Une case déjà ouverte est
  figée, mais une case refermée pour tous (fuseau changé vers l'ouest) avant toute livraison
  pourrait être remplacée ; une réaction ne doit pas commenter une autre photo que celle vue. La
  révision de la photo entre dans la signature et dans la clé de la mémoire locale : les
  réactions de la nouvelle photo repartent à 1 sans que l'ancien plancher les refuse, et une
  ancienne réaction ne peut pas être resservie sur la nouvelle photo.
- Limite de débit : le compteur par IP `calendar_change` des écritures des calendriers et des
  items (1 000 par 24 h), tenu par l'action serveur. Pas de nouveau compteur : une réaction est
  une écriture sur un item, et le nombre de lignes est borné par le nombre d'items reçus.

### D4. Interface

- Visionneuse du destinataire : sous la photo, la palette d'emojis et « Ajouter un mot ». La
  réaction existante est relue depuis la copie de l'auteur.
- Vue du mois du propriétaire : une pastille sur les jours dont une photo a reçu une réaction ;
  dans l'éditeur du jour, la liste des réactions (pseudo, emoji, mot). Une réaction dont la
  signature ne se vérifie pas n'est pas affichée.
- Pas de notification en V1 (ni email ni push). Une notification viendrait plus tard, sans
  contenu (règle 10).

## Alternatives écartées

- **Réaction en clair** (emoji seul en clair, mot chiffré) : l'emoji est aussi une donnée privée
  (règle 1).
- **Chiffrement avec la clé de l'item** : partagée par tous les destinataires (voir D2).
- **Un seul scellé pour l'expéditeur** : l'auteur ne pourrait pas relire sa réaction sur un autre
  appareil, ni la modifier en connaissant son contenu.
- **Plusieurs réactions par destinataire, ou un fil de discussion** : hors du besoin exprimé ; la
  clé primaire composite pourra devenir un identifiant propre par migration additive.
- **Nouveau compteur de débit** : il faudrait une valeur d'enum de plus et un retour arrière
  délicat, pour un risque déjà couvert par `calendar_change` (D3).

## Conséquences

- Modification de `packages/crypto` et nouvelles politiques RLS, à signaler dans la PR
  (règle 6). Aucune dépendance ajoutée.
- Le module crypto n'utilise que `crypto_box_seal`, `crypto_sign_detached` et
  `crypto_generichash`, disponibles dans `react-native-libsodium` : le mobile le réutilisera tel
  quel.
- Limites :
  - pas de notification, pas de réponse du propriétaire, pas de réaction d'un expéditeur sur ses
    propres photos ;
  - un serveur malveillant peut toujours retenir la dernière réaction ou tombe (ne rien
    montrer de récent) : il ne peut pas en fabriquer ni en servir une plus ancienne sans être
    détecté par un appareil qui a déjà vu la suivante ;
  - le serveur voit les métadonnées : qui a réagi, à quelle photo, quand et combien de fois
    (voir SECURITY.md) ;
  - un destinataire retiré puis invité de nouveau repart sans réaction (lignes supprimées avec
    ses clés) ; sa nouvelle réaction reprend en révision 1 et un navigateur qui avait vu une
    révision plus haute pour cette photo la refuse (échec fermé) jusqu'à ce que la révision
    dépasse le plancher. Cas rare, sans fuite. Pour la même raison, un navigateur qui n'a jamais
    vu la suite peut se voir resservir une réaction authentique écrite avant le retrait (comme un
    navigateur neuf). Accepté pour la bêta (relecture de sécurité 2, N1) ; correction possible :
    garder côté serveur une ligne-plancher sans contenu au lieu de la supprimer. L'auteur peut
    toujours retirer une réaction devenue illisible pour lui (bouton « Retirer ma réaction
    précédente ») ;
  - l'expéditeur lit au plus 6 000 réactions par calendrier en une requête (200 photos ×
    30 destinataires), sans pagination.
