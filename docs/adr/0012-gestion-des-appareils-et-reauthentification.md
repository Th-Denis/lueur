# 0012. Gestion des appareils et réauthentification sans nouvelle session

- Statut : accepté (décisions prises en autonomie par Claude le 2026-11-30, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-11-30

## Contexte

L'étape 3 des specs se termine par la gestion des appareils : voir les appareils connectés au
compte et en déconnecter un à distance (specs, « Sessions »). L'[ADR 0008](0008-schema-comptes-cles-appareils.md)
a déjà posé les règles en base :

- la révocation est une mise à jour de `public.devices` sous RLS ; un trigger supprime la session
  (et ses refresh tokens) et journalise ;
- se déconnecter soi-même est toujours permis ;
- déconnecter un **autre** appareil exige un appareil courant vérifié, une authentification de
  **premier facteur** de moins de 10 minutes (claim `amr`, liste fermée de méthodes) et, si le
  compte a la MFA, `aal2` en plus. Thibaut (2026-11-29) : `aal2` seul ne suffit pas, une session
  `aal2` ancienne et volée ne doit pas déconnecter les appareils légitimes.

Sa section « À faire en 3d » demande une **réauthentification sans nouvelle session**. Sans elle,
pour rafraîchir `amr`, l'utilisateur doit se reconnecter : nouvelle session, donc nouvel appareil,
une place consommée sur les 10 par 24 h, et une nouvelle vérification par la phrase de
récupération.

Contrainte : Supabase Auth (GoTrue) n'a pas de point d'entrée qui vérifie un mot de passe sans
ouvrir de session, et n'ajoute jamais de méthode `amr` à une session existante.

## Décision

### Page des appareils

- `/reglages/appareils` (lien depuis « Sécurité du compte ») : appareils actifs du compte (non
  révoqués et liés à une session), avec nom, état vérifié, dernière activité et date d'ajout, dans
  le fuseau du profil. L'appareil courant est signalé. Aucune donnée de session ni jeton push ne
  part vers le navigateur.
- Gardes : session et étape MFA, puis clés publiées et appareil vérifié (la RLS ne montre les
  autres appareils qu'à un appareil vérifié).
- « Déconnecter cet appareil » pour chaque autre appareil, par action serveur sous le JWT de
  l'utilisateur (le serveur ne révoque jamais « à sa place »). L'appareil courant est exclu par
  le filtre ; on se déconnecte soi-même par « Se déconnecter ».
- Après une déconnexion réussie, email `device_revoked` au titulaire (texte fixe, sans nom
  d'appareil ni lieu, règle 10), envoyé **après** l'acceptation de la base.

### Réauthentification par une session de preuve vérifiée en base

1. Si la base refuse la déconnexion (42501), l'interface demande le mot de passe, plus le code
   TOTP si le compte a la MFA.
2. L'action serveur compte l'essai sur les compteurs de **connexion** (`sign_in`, IP puis email du
   compte) et, si MFA, sur ceux de l'étape MFA (`mfa_verify`), puis réclame le code (anti-rejeu,
   `claim_totp_code`). Mêmes compteurs que la connexion : un tiers qui tient une session ne gagne
   aucun essai de mot de passe en passant par les réglages.
3. Un client Supabase anonyme **isolé** (sans cookie) ouvre une **session de preuve** : mot de
   passe, puis TOTP si demandé. Ses jetons ne quittent pas le serveur ; seul son identifiant en
   sort.
4. `public.record_session_reauthentication(p_user_id, p_session_id, p_proof_session_id)`
   (service_role) vérifie **en base** la session de preuve : du même compte, distincte de la
   session courante, liée à aucun appareil, avec une authentification `password` de moins de
   10 minutes dans `auth.mfa_amr_claims`, et `totp` aussi si le compte a un facteur vérifié. Elle
   la **supprime**, puis attache à la session courante une preuve datée par le serveur
   (`private.session_reauthentications`, une ligne par session, supprimée avec elle). Elle
   renvoie un booléen : une exception annulerait aussi la suppression de la session de preuve,
   faite même en cas de refus.
5. `private.request_is_recently_authenticated()` accepte comme premier facteur récent soit `amr`
   (inchangé), soit une preuve de moins de 10 minutes **de la session du JWT**. La condition
   `aal2` si MFA reste exigée dans les deux cas.

Pourquoi la base vérifie la session de preuve au lieu de croire le serveur : relecture du
data-architect (3d). Avec une simple vérification du mot de passe par le serveur, une session
`aal2` volée plus le mot de passe suffisaient, sans TOTP, alors qu'une nouvelle connexion exige
les deux. En exigeant `totp` sur la session de preuve, la règle de Thibaut reste aussi stricte
qu'avec une reconnexion, et la base ne fait pas confiance au serveur applicatif sur parole.

### Relecture de sécurité de 3d (NON BLOQUANTE)

- **N1, facteurs inconnus** : la base exige le TOTP dès qu'un facteur vérifié existe, même enrôlé
  hors de notre parcours. La réauthentification retire donc d'abord ces facteurs (journal
  `mfa_factor_removed`, email), comme la connexion (ADR 0010) ; sinon une session volée qui
  enrôle son propre TOTP empêcherait le titulaire de déconnecter l'appareil volé.
- **N2, journal** : une preuve enregistrée est journalisée `sign_in_succeeded`, un échec
  `sign_in_failed`.
- **N3, défense en profondeur** : la base n'accepte ni ne supprime comme session de preuve qu'une
  session créée depuis moins de 2 minutes, pour qu'aucune session légitime sans appareil
  (connexion ou amorçage en cours) ne soit supprimée par erreur.
- **Question : un compte sans MFA est-il assoupli ?** Avec 3d, une session vérifiée volée et le
  mot de passe suffisent à déconnecter un autre appareil. Ce n'est pas un pouvoir nouveau : depuis
  3b-2, n'importe quelle session (étape MFA passée) peut déjà « Déconnecter tous mes appareils »,
  sans mot de passe. La règle de l'ADR 0008 protège surtout les comptes avec MFA, et 3d la garde
  intacte. Décision en autonomie (Claude, 2026-11-30) : accepté.
- **Question : email après une réauthentification réussie ?** Non : toute déconnexion effective
  produit déjà l'email `device_revoked`, et la preuve seule ne donne aucun accès aux données. Un
  email de plus multiplierait les alertes sans information utile ; la ligne de journal suffit.
  Décision en autonomie (Claude, 2026-11-30).

### Hors périmètre

- **Renommer un appareil** : la base le permet déjà (colonne `name`, appareil vérifié) ; reporté,
  le nom déduit du navigateur suffit pour la bêta.
- **Validation d'un nouvel appareil depuis un appareil existant** (jumelage par QR code) : étape
  10, décision de Thibaut du 2026-11-28.
- **Notification sur les autres appareils** (specs, sécurité) : pas de push sur le web ; l'email
  en tient lieu jusqu'au mobile.

## Alternatives écartées

- **Se reconnecter** (état avant 3d) : coût décrit dans le contexte.
- **Vérifier le mot de passe en base** (`crypt()` de pgcrypto sur `auth.users.encrypted_password`) :
  primitive hors libsodium (règle 2), mot de passe en paramètre SQL (risque de journalisation,
  règle 5), dépendance au format interne de GoTrue.
- **Preuve enregistrée sur la seule parole du serveur** (mot de passe vérifié, puis
  `record_session_reauthentication(user, session)`) : affaiblit la MFA (voir la décision).
- **`reauthenticate` de GoTrue** (code envoyé par email) : prouve l'accès à la boîte mail, pas le
  mot de passe, et n'ajoute pas de méthode à `amr`.
- **Consommer la preuve à la première déconnexion** : gênant pour qui retire plusieurs appareils
  perdus, sans gain réel (même durée que `amr`).

## Conséquences

- Plus besoin de se reconnecter pour déconnecter un appareil perdu : aucune place consommée sur
  les 10 nouveaux appareils par 24 h, aucune nouvelle vérification par la phrase.
- Chaque réauthentification ouvre puis supprime une session GoTrue (sans appareil, donc sans accès
  aux données). Si la base est en panne après l'ouverture, le serveur ferme la session de preuve
  lui-même ; si cela échoue aussi, elle expire seule (code technique
  `reauthentication_session_not_closed`, sans donnée).
- La preuve n'est pas consommée à l'usage : pendant 10 minutes, la session peut déconnecter
  plusieurs appareils, comme avec un `amr` frais.
- La limite par IP de GoTrue voit l'IP du serveur Next.js (relecture 3b, N2) : un 429 est traité
  comme une panne, pas comme un mot de passe faux.
- Une session ouverte par lien magique ou code email se réauthentifie aussi par mot de passe ; un
  compte sans mot de passe utilisable devra se reconnecter (cas marginal, inscription par mot de
  passe obligatoire).
