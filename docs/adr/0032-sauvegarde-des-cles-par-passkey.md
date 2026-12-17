# 0032. Sauvegarde des clés par passkey (WebAuthn PRF)

- Statut : accepté (plan validé par Thibaut le 2026-12-01 ; détails décidés par Claude). Complète
  les ADR 0007 (sauvegarde par phrase), 0011 (clés web) et 0027 (phrase « plus tard »). Mis en
  œuvre par les PR 1 à 3 (D6 : ce qu'a fait la PR 3) ; deux points restent en suivi (voir
  Conséquences). Parcours d'inscription précisé par l'[ADR 0045](0045-passkey-par-defaut.md)
  (passkey par défaut, phrase en secours).
- Date : 2026-12-01

## Contexte

Retrouver ses clés sur un nouvel appareil exige aujourd'hui les 12 mots de la phrase de
récupération (ADR 0007). C'est lourd, et l'application installée sur iPhone, qui a son propre
stockage, est justement un nouvel appareil (ADR 0031). Une passkey enregistrée pour `lueur.photo`
est gardée dans le trousseau iCloud ou le gestionnaire de mots de passe Google : elle est
disponible dans Safari, dans l'application installée et sur les autres appareils du même compte
iCloud ou Google. L'extension WebAuthn « PRF » permet d'en tirer, sur l'appareil seulement, un
secret de 32 octets propre à la passkey.

## Décision

### D1. Une seconde sauvegarde, chiffrée par passkey

- `packages/crypto` (`passkey-backup.ts`) : la sortie PRF (32 octets) est dérivée par BLAKE2b à clé
  (`crypto_generichash`), avec pour données « `lueur/passkey-backup/v1|<compte>|<passkey>` », en une
  clé XChaCha20-Poly1305 qui chiffre les mêmes clés privées que la sauvegarde par phrase. Données
  associées identiques : une enveloppe n'est valable que pour son compte et sa passkey.
- Entrée PRF fixe `lueur/passkey-prf/v1` : l'unicité vient du secret propre à chaque passkey.
- Pourquoi pas Argon2id : la sortie PRF a 256 bits d'entropie ; un ralentissement n'apporte rien.
- La sortie PRF, la clé dérivée et les clés privées en clair ne quittent jamais l'appareil
  (règle 1) ; le serveur ne garde que l'enveloppe (169 octets).

### D2. La passkey ne sert qu'à retrouver les clés, pas à se connecter

La connexion reste par mot de passe ou lien email (choix recommandé et retenu). Le serveur ne
vérifie donc pas d'assertion WebAuthn : la passkey n'est qu'une source de secret côté appareil. Un
client malveillant ne pourrait enregistrer qu'une enveloppe inutilisable pour son propre compte.

### D3. Données et droits

- Table `public.user_key_passkey_backups` : compte, jeu de clés sauvegardé (`user_key_id`),
  identifiant de passkey (base64url), enveloppe, dates. Au plus 5 passkeys par compte.
- Enregistrement et retrait : depuis un appareil vérifié seulement, limités en débit, audités ;
  un email d'alerte sans contenu suit chaque ajout.
- Remise d'une enveloppe : mêmes règles que la remise de la sauvegarde par phrase
  (`deliver_key_backup` : session en cours d'amorçage, débit limité), pour la passkey réellement
  utilisée.
- Une passkey n'est valable que pour le jeu de clés actif : après une rotation, ses enveloppes
  sont périmées.

### D4. Parcours

- Création : Réglages → Sécurité, « Ajouter une passkey » ; proposée aussi à l'inscription quand
  l'appareil gère la PRF, avant la phrase (qui reste recommandée, notable « plus tard »).
- Nouvel appareil (et application installée sur iPhone) : « Retrouver mes clés avec ma passkey »
  (passkey découvrable, sans liste d'identifiants), la phrase en secours.
- Sans PRF (iOS 17 et moins, certains gestionnaires) : rien ne change, la phrase reste le moyen.

### D5. Paramètres WebAuthn (PR 2, relecture)

- Création : passkey découvrable (`residentKey: required`), vérification de l'utilisateur exigée,
  algorithmes ES256 et RS256, aucune attestation demandée ; `user.id` = UUID du compte (aucune donnée
  personnelle), `user.name` = pseudo (déjà connu des contacts ; synchronisé chez Apple ou Google ;
  périmé après un changement de pseudo : acceptable, l'email serait pire). Passkeys déjà
  enregistrées exclues (`excludeCredentials`) pour éviter un doublon qui remplacerait l'ancienne.
- Aucune assertion ni attestation n'est vérifiée côté serveur (D2) : à revoir **obligatoirement**
  si la passkey devient un moyen de connexion.
- Emails d'alerte d'ajout et de retrait **jamais plafonnés** (chaque changement est déjà borné en
  base à 10 par 24 h), comme la remise de sauvegarde (relecture 8b-1, N1).
- Pour la PR 3 : retrait atomique (fonction qui renvoie « supprimé » au lieu d'une lecture
  préalable), `rp.id` fixé explicitement pour `create` et `get`, et contrôle de `userHandle` avant
  la remise.

### D6. Restauration sur un nouvel appareil (PR 3)

- **Remise** (`deliverPasskeyBackupToDevice`) : mêmes contrôles et même compteur que la phrase
  (`key_backup_delivery` par IP, compteur par compte commun tenu en base), email
  `key_backup_delivered` sans contenu avant de rendre l'enveloppe. Passkey inconnue ou d'un autre
  compte : même réponse `no_backup` (aucune énumération). L'action renvoie aussi les clés
  publiques du jeu actif ; le navigateur les compare aux clés déchiffrées avant de les ranger
  dans le coffre (N4 de la relecture PR 1).
- **`userHandle` contrôlé strictement** : absent ou différent du compte de la session, la
  restauration s'arrête dans le navigateur, avant toute remise comptée.
- **RP ID explicite** = `window.location.hostname`, pour `create` et `get` (D5).
- **Retrait atomique** : `remove_passkey_backup` renvoie un booléen (migration
  `20261211090000`), vrai si et seulement si CET appel a supprimé la ligne (verrou `FOR UPDATE`) ;
  l'email de retrait n'est envoyé que dans ce cas, donc un seul email même pour deux retraits.
- **Écran de restauration** : bouton « Retrouver mes clés avec ma passkey » si l'appareil gère
  probablement les passkeys ; la phrase reste toujours proposée.
- **Suggestion sur `/espace`** : « Ajoutez une passkey » si le compte n'en a aucune, lue côté
  serveur dans un `<Suspense>` (`PasskeySuggestionLoader`, aucune action serveur au chargement),
  écartable localement (préférence `localStorage`, sans donnée).
- **Relecture de sécurité PR 3 : non bloquante.** Corrigés : N1 (clés effacées dans `finish`
  même en cas d'exception), N2 (copie de la sortie PRF faite en dernier, plus rien ne peut lever
  après elle), N5 (sonde PRF dans l'e2e de restauration : la sortie PRF n'apparaît dans aucune
  requête).

## Alternatives écartées

- **Passkey comme moyen de connexion** : utile, mais chantier distinct (vérification
  d'assertions, lien avec Supabase Auth) ; écartée pour l'instant.
- **Transfert des clés d'appareil à appareil** (QR code, appareil vérifié qui approuve) : plus
  complexe, et inopérant pour l'application iPhone sur le même téléphone.
- **Argon2id sur la sortie PRF** : inutile pour un secret de 256 bits.

## Conséquences

- Livraison en trois PR : (1) cryptographie, base et RLS ; (2) création et gestion des passkeys ;
  (3) restauration sur un nouvel appareil.
- `KeyVault.hasActiveKeys` teste la présence des clés sans les déchiffrer (relecture 0031, N2).
- Tests e2e avec l'authentificateur virtuel de Chromium (PRF simulée).
- Suivi (relecture PR 3) :
  - **N3** : RP ID tiré du nom d'hôte. Si le site devient joignable sous un autre nom que
    `lueur.photo`, le fixer par configuration ; **question ouverte à Thibaut**.
  - **N4** : `restorePasskeyKeyBackup` rend les clés publiques lues dans l'enveloppe ; les
    recalculer depuis les clés privées, dans une PR `packages/crypto` signalée (règle 6).
    **Corrigé** avec le suivi N5 de l'ADR 0047 : `assertKeyPairsConsistent` (voir SECURITY.md,
    « Cohérence des clés reçues »).
