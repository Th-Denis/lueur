# 0045. Passkey proposée par défaut à l'inscription, phrase en secours

- Statut : accepté (demande de Thibaut du 2026-12-17 : « proposer le système de passkey par
  défaut, et ne proposer la phrase que si la personne ne veut pas de passkey » ; parcours et règle
  de synchronisation validés le même jour ; détails décidés par Claude). Modifie l'ADR 0027
  (phrase « plus tard ») et précise l'ADR 0032, D4 (parcours). Règle de synchronisation (D2 à
  D4) remplacée par l'[ADR 0046](0046-kit-de-secours.md) : kit de secours obligatoire, plus de
  « Plus tard ».
- Date : 2026-12-17

## Contexte

L'ADR 0032 a ajouté la sauvegarde des clés par passkey (WebAuthn PRF). Elle prévoyait de la
proposer à l'inscription, avant la phrase ; en pratique, l'inscription affichait toujours les
12 mots, et la passkey n'était suggérée qu'ensuite, dans l'espace. Or noter 12 mots puis en
ressaisir 3 reste le passage le plus lourd de l'inscription (ADR 0027), alors que la plupart des
utilisateurs, sur iPhone ou Android, ont un trousseau qui synchronise les passkeys.

Contrainte : le serveur n'accepte l'enveloppe d'une passkey que d'un appareil vérifié, pour le jeu
de clés actif (ADR 0032, D3). La phrase et sa sauvegarde chiffrée sont créées en même temps que les
clés (ADR 0007, 0011) ; les supprimer changerait le format et la base.

Risque : sans phrase notée, la passkey devient le seul secours. Elle ne survit à la perte de
l'appareil que si elle est **synchronisée** ; une passkey liée à l'appareil (Windows Hello local,
clé physique) disparaît avec lui.

## Décision

### D1. Parcours de l'inscription

Si l'appareil gère probablement les passkeys avec PRF (`passkeyLikelySupported`) :

1. « Créer mes clés » génère les clés, la phrase et sa sauvegarde, comme avant ;
2. écran « Protégez vos clés avec une passkey », avec « Activer la passkey » et « Utiliser une
   phrase de récupération à la place » ;
3. au clic, la passkey est créée **dans le geste** (Safari refuse WebAuthn hors d'un geste
   récent ; la bibliothèque crypto est donc chargée à l'étape 1), puis les clés privées sont
   chiffrées tout de suite avec la sortie PRF, effacée juste après ;
4. la phrase est mise de côté comme pour « Plus tard » (ADR 0027, D2), les clés publiées,
   l'appareil vérifié, puis l'enveloppe enregistrée.

La phrase existe donc toujours, en secours, gardée chiffrée dans le coffre de cet appareil
jusqu'à ce qu'elle soit notée ; la sauvegarde publiée est la même qu'avant.

Annulation : on reste sur l'écran (réessayer ou choisir la phrase), rien n'est publié. Pas de PRF,
doublon ou erreur : parcours de la phrase, inchangé. Passkey créée mais sortie PRF non lue (second
geste annulé ou perdu, quand l'authentificateur ne la donne pas à la création) : erreur distincte
`prf_unread` (`passkey-webauthn.ts`), parcours de la phrase sans proposer de réessayer, ce qui
créerait une seconde passkey (relecture de sécurité, N1). Appareil sans passkey : rien ne change.

### D2. La phrase n'est facultative que si la passkey est synchronisée

Après l'enregistrement, le navigateur lit les indicateurs WebAuthn BE et BS (« synchronisable »,
« synchronisée ») des données d'authentificateur (`isCredentialBackedUp`) :

- **synchronisée** : arrivée dans l'espace. Le bandeau « Notez votre phrase » disparaît des
  rubriques ; un rappel discret reste dans les réglages (`/espace`) ;
- **liée à l'appareil**, ou information absente : page de la phrase
  (`/espace/phrase?raison=passkey-locale`), avec une explication ;
- **enregistrement refusé** après la publication : page de la phrase
  (`?raison=passkey-echec`), seul secours restant.

Le paramètre `raison` est validé par Zod contre une liste fermée et ne change qu'un texte.

Ces indicateurs viennent du navigateur et ne sont pas vérifiés par le serveur (aucune
attestation, ADR 0032, D5) : ils ne choisissent qu'un parcours. Un navigateur qui mentirait ne
tromperait que son propre utilisateur ; aucun accès n'en dépend.

### D3. Préférence locale

« Une passkey synchronisée protège ce compte » est une préférence `localStorage`
(`lueur-passkey-synced:<userId>`, valeur « 1 »), posée par l'inscription ou par « Ajouter une
passkey » quand la passkey est synchronisée, et retirée quand la liste des passkeys du compte n'en
contient plus aucune pour le jeu de clés actif (liste vide, ou passkeys « à réenregistrer » après
une rotation des clés : relecture de sécurité, N2). Elle n'est posée par l'inscription qu'après
l'enregistrement réussi de l'enveloppe. Pourquoi locale : la phrase « à noter » n'existe que dans le coffre de l'appareil qui a créé
le compte, le rappel vit au même endroit. Ce n'est pas un secret, et la modifier ne change que
l'insistance d'un rappel. Stockage indisponible : rappel insistant (choix prudent).

### D4. Dernière passkey

La dernière passkey du jeu actif ne se retire pas tant que la phrase attend d'être notée dans le
coffre de ce navigateur : un message mène à `/espace/phrase`. Sur un autre appareil (où l'on ne
sait pas si la phrase est notée), la confirmation prévient sans bloquer. C'est une garde
d'interface, pas un contrôle de sécurité : le serveur ne sait pas si la phrase est notée.

## Alternatives écartées

- **Supprimer la phrase quand une passkey existe** : changerait le format de sauvegarde et la base
  (ADR 0007), et laisserait sans secours un utilisateur dont le compte iCloud ou Google est perdu.
- **Créer la passkey avant de générer les clés** (un seul clic) : garderait la sortie PRF en
  mémoire pendant Argon2id (plusieurs secondes) sans gain réel ; l'ordre retenu ne la garde que le
  temps d'un chiffrement.
- **Enregistrer l'état de synchronisation côté serveur** : migration pour un simple rappel, et
  donnée non vérifiable (aucune attestation).
- **Imposer la phrase même avec une passkey synchronisée** (état actuel) : contraire à la demande,
  pour un gain faible quand le trousseau est synchronisé.

## Conséquences

- Pour la plupart des utilisateurs sur iPhone ou Android, l'inscription ne demande plus rien à
  noter : un Face ID suffit.
- L'email d'alerte « passkey ajoutée » part dès l'inscription (ADR 0032, D3) : attendu, sans
  contenu.
- Une passkey créée puis inutilisée (publication refusée après la création, par exemple délai
  d'une heure dépassé) peut rester dans le trousseau : sans enveloppe, elle ne donne accès à rien.
- Risque assumé : avec une passkey synchronisée et une phrase jamais notée, perdre à la fois tous
  ses appareils ET l'accès au compte iCloud ou Google fait perdre les photos. Le rappel discret et
  le blocage du retrait de la dernière passkey le limitent.
- Aucune modification de `packages/crypto`, de la base ni des politiques RLS.
- Tests : `authenticator-flags.test.ts`, `phrase-after-passkey.test.ts` (unitaires) ;
  `e2e/passkey-signup.spec.ts` (synchronisée, liée à l'appareil, refus, enregistrement impossible
  après la publication — relecture de sécurité, N3 —, sortie PRF jamais envoyée, dernier retrait
  bloqué).
