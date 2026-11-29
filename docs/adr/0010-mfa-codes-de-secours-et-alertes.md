# 0010. MFA TOTP, codes de secours, réglages de sécurité et emails d'alerte

- Statut : accepté (décisions validées par Thibaut le 2026-11-29)
- Date : 2026-11-29

## Contexte

L'étape 3b-2 termine l'authentification web décrite par l'[ADR 0009](0009-authentification-web-serveur.md).
Elle reprend la section « Reste pour 3b-2 » de l'[ADR 0008](0008-schema-comptes-cles-appareils.md) :

- la MFA TOTP, proposée à l'utilisateur ;
- les codes de secours ;
- le changement de mot de passe depuis les réglages ;
- les emails de notification sans contenu (règle 10) ;
- l'étude du filtrage des routes de Supabase Auth (GoTrue) qu'une session volée pourrait
  détourner.

Faits établis pendant l'étude (GoTrue v2.198.0, CLI Supabase 3.2.0) :

- **Alertes natives.** GoTrue envoie lui-même des alertes « mot de passe changé », « adresse
  changée », « facteur MFA ajouté » et « facteur MFA retiré ». Elles partent aussi quand on
  l'appelle directement, sans passer par le site.
- **Ce que GoTrue ne signale pas.** Il n'envoie rien pour une déconnexion globale, ni pour la
  suppression d'un facteur par l'API admin (`DELETE /admin/users/{id}/factors/{id}`).
- **Codes de secours natifs.** GoTrue en propose depuis la v2.197, mais la CLI 3.2 ne sait pas
  les activer (aucune clé de configuration).
- **Routes publiques.** Sur Supabase Cloud, l'adresse de GoTrue est publique et ne peut pas être
  filtrée. Une session volée peut donc appeler `/logout?scope=others|global` ou `/factors`
  directement.

## Décision

### Activation et retrait de la MFA (ADR 0008, Q2)

- **Où.** On active et on retire la MFA depuis `/reglages/securite`, par des actions serveur.
- **Fraîcheur.** Les deux opérations exigent une authentification de **premier facteur de moins
  de 10 minutes**. La liste des méthodes acceptées est fermée et identique à celle de
  `private.request_is_recently_authenticated()` : `password`, `otp`, `magiclink`, `oauth`,
  `sso/saml`. Un code TOTP ne compte pas : une session volée qui enrôlerait son propre TOTP ne
  « rajeunirait » pas son authentification.
- **Retrait.** Il faut en plus une session `aal2`.
- **Activation, pas à pas :**
  1. les activations abandonnées (facteurs non vérifiés) et les facteurs inconnus sont retirés ;
  2. un facteur TOTP est créé, et la page affiche son QR code (SVG dans une balise `<img>`) et son
     secret ;
  3. l'utilisateur saisit un premier code ;
  4. le serveur génère 10 codes de secours et enregistre leurs empreintes avec le facteur ;
  5. si cet enregistrement échoue, le facteur tout juste vérifié est retiré.
- **Contrôles.** Chaque code saisi est compté avant sa vérification (`mfa_verify`, par IP puis
  par compte). L'identifiant du facteur renvoyé par le formulaire doit désigner un facteur **non
  vérifié du compte de la session**.

### Codes de secours (décision de Thibaut du 2026-11-29)

- **Format.** 10 codes de 12 symboles de l'alphabet base32 de Crockford, soit 60 bits chacun,
  générés par libsodium (`@lueur/crypto/server`, `generateMfaRecoveryCodes`). Ils sont affichés
  **une seule fois**.
- **Empreinte.** BLAKE2b-256 à la clé serveur `mfa-recovery-code` (ADR 0009). Le message contient
  une étiquette de domaine, l'identifiant du compte et le code normalisé. Seules ces empreintes
  vont en base.
- **Stockage.** Les tables `private.mfa_enrollments` et `private.mfa_recovery_codes` sont
  accessibles par des enveloppes `public` réservées à `service_role` (`register_mfa_enrollment`,
  `consume_mfa_recovery_code`, `unknown_verified_mfa_factors`, `remaining_mfa_recovery_codes`).
  Si le facteur disparaît, ses codes disparaissent aussi (cascade). Voir docs/DATA_MODEL.md.
- **Usage unique.** Un code utilisé à l'étape MFA de la connexion :
  - retire le TOTP du compte, par l'API admin ;
  - est journalisé (`mfa_recovery_code_used` par la base, `mfa_factor_removed` par le serveur) ;
  - déclenche un email au titulaire.
- **Conditions d'usage.** Il faut un premier facteur, ou un lien de réinitialisation
  (`recovery`), de moins de 10 minutes. Sans cette exception, un titulaire qui aurait perdu à la
  fois son mot de passe et son application ne pourrait jamais revenir.
- **Budget commun.** Codes TOTP et codes de secours partagent le même compteur `mfa_verify`.
- **Codes natifs écartés.** On ne prend pas les codes natifs de GoTrue : la CLI ne sait pas les
  activer. Ils restent désactivés par défaut, donc une session volée ne peut pas en générer.

### Facteurs inconnus (décision de Thibaut du 2026-11-29)

- **Facteurs reconnus.** Le site ne reconnaît que les facteurs enrôlés par son propre parcours,
  c'est-à-dire présents dans `private.mfa_enrollments`.
- **Pourquoi.** Une session volée peut enrôler et vérifier son propre TOTP directement auprès de
  GoTrue. Sans cette règle, le titulaire serait bloqué à sa connexion suivante, sans code de
  secours.
- **Conséquences :**
  - les gardes des pages n'exigent pas un facteur inconnu ;
  - à la connexion (mot de passe ou lien email), tout facteur vérifié inconnu est supprimé par
    l'API admin, journalisé (`mfa_factor_removed`, sans acteur) et signalé par un email ;
  - si l'état de la MFA ne peut pas être lu, la connexion est refusée (refus fermé).

### Étape MFA de la connexion

- **Redirection.** Une session `aal1` d'un compte qui a un facteur connu est renvoyée vers
  `/connexion/verification` par toutes les pages réservées. Une connexion par lien email ne
  contourne pas l'étape.
- **Réinitialisation.** Le nouveau mot de passe exige `aal2` quand la MFA est active. La page à
  ouvrir ensuite (`next`) reste prise dans la liste fermée.
- **Actions serveur.** Une action serveur s'appelle par POST sans afficher sa page : chaque action
  des réglages (mot de passe, déconnexion de tous les appareils) et le choix du pseudo revérifient
  l'étape MFA (`checkSecondFactor`). Règle à suivre pour toutes les actions de l'étape 3c.
- **Code TOTP à usage unique.** Un test e2e a montré que GoTrue v2.198 accepte deux fois le même
  code pendant sa fenêtre. Le serveur web « réclame » donc chaque code (`public.claim_totp_code`,
  empreinte BLAKE2b à la clé serveur `totp-replay`, propre à cet usage, conservée 3 minutes) AVANT de le transmettre : un code déjà présenté
  pour le compte, juste ou faux, est refusé sans appel à GoTrue (ASVS 4.0.3, exigence 2.8.4).

### Changement du mot de passe depuis les réglages

- **Mot de passe actuel.** Il est vérifié par GoTrue (`require_current_password`).
- **Comptage.** Chaque essai est compté comme une tentative de connexion (IP et email du compte),
  avant l'appel. L'email est lu par l'API admin, jamais dans le formulaire.
- **Après le changement.** Le nouveau mot de passe est vérifié par Have I Been Pwned, toutes les
  autres sessions sont fermées et GoTrue envoie son alerte.
- **Limite de GoTrue.** Une session ouverte par lien magique ou code email n'a pas à fournir le
  mot de passe actuel : elle prouve déjà l'accès à la boîte mail, qui permet de toute façon de
  réinitialiser le mot de passe.

### Emails d'alerte (décision de Thibaut du 2026-11-29)

- **Alertes natives de GoTrue** (supabase/config.jsonc) : mot de passe changé, adresse changée,
  MFA activée, MFA retirée. Leurs gabarits sont dans `supabase/templates/`.
- **Emails du serveur web** (nodemailer, SMTP), pour ce que GoTrue ne couvre pas :
  - code de secours utilisé ;
  - facteur inconnu retiré ;
  - tous les appareils déconnectés.
  - Les mêmes outils serviront à l'étape 3c.
- **Contenu.** Textes fixes, en liste fermée : aucune adresse, aucun appareil, aucune IP, **aucun
  lien** (un email de sécurité sans lien ne peut pas servir de modèle d'hameçonnage).
  L'adresse du destinataire vient de l'API admin.
- **SMTP.** TLS obligatoire en production (`implicit` ou `starttls`, au moins TLS 1.2,
  certificat vérifié), sauf adresse de bouclage : Mailpit des tests e2e. En local, Mailpit
  (port 54325) ; à l'étape 9, Scaleway TEM.
- **Échec d'envoi.** Il ne bloque pas l'action et n'est signalé que par un code technique
  anonyme. Refuser une action de sécurité parce que le SMTP est en panne offrirait un déni de
  service.

### Routes de GoTrue détournables (ADR 0008, Q1 ; décision de Thibaut du 2026-11-29)

- **Bêta sur Supabase Cloud.** Pas de filtrage possible : le risque est documenté (voir
  conséquences).
- **Auto-hébergement (après la bêta privée de l'étape 9, avant l'application mobile de l'étape 10
  et toute bêta publique).** Le proxy placé devant GoTrue bloquera, pour les requêtes
  venues de l'extérieur :
  - `/token` (connexion par mot de passe, renouvellement) ;
  - `/logout` avec une portée autre que `local` ;
  - `PUT /user` ;
  - `/factors*`.
    Seul le serveur web les appelle.

### Essais de codes directement auprès de GoTrue (relecture 3b-2, B1 ; Thibaut, 2026-11-29)

- **Constat.** Nos compteurs (`sign_in`, `mfa_verify`) ne voient que les essais faits par le site.
  Qui connaît le mot de passe et la clé anon peut ouvrir une session `aal1` par
  `POST /auth/v1/token`, puis essayer des codes TOTP par `/factors/{id}/challenge` et `/verify`,
  en changeant d'IP. Seule la limite par IP de GoTrue s'applique : ni compteur par compte, ni
  journal, ni alerte. Un code (environ 3 valeurs sur 10⁶ acceptées par essai) tombe en quelques
  jours. La même faiblesse touche déjà le verrou des mots de passe (3b-1).
- **Décision : risque accepté et documenté pour la bêta**, aux conditions suivantes :
  - la clé anon reste réservée au serveur web (jamais envoyée au navigateur) ;
  - aucune bêta publique ni application mobile avant le proxy de l'auto-hébergement, qui filtrera `/token`,
    `/factors*`, `/logout` et `/user` depuis l'extérieur.
- **Rejeu.** Pour la même raison, l'anti-rejeu des codes TOTP ne protège que le chemin du site :
  un code observé peut encore être rejoué directement auprès de GoTrue pendant sa fenêtre (90 s).
- **Écarté.** Le hook GoTrue `mfa_verification_attempt` compterait ces essais, mais il est réservé
  aux offres payantes de Supabase Cloud (à confirmer) ; il pourra être réexaminé une fois
  l'auto-hébergement en place.

## Conséquences

- **Session volée, risque résiduel de la bêta :**
  - elle peut fermer les autres sessions du compte ; aucune alerte ne part, et la base ne voit
    pas l'appel ;
  - elle peut enrôler un TOTP : l'alerte native part, et le facteur est supprimé à la connexion
    suivante du titulaire ;
  - elle peut retirer le TOTP du titulaire seulement si elle a obtenu `aal2` par son propre
    facteur : l'alerte native part.
- **Suppression d'un facteur et `aal2`.** La suppression par l'API admin ramène en `aal1` les
  sessions qui avaient obtenu `aal2` par ce facteur (`DowngradeSessionsToAAL1` dans le code de
  GoTrue, comme le retrait par l'utilisateur) : une session volée qui avait enrôlé son propre TOTP
  perd son `aal2` quand le facteur est supprimé.
- **Limites connues, sans effet sur la sécurité aujourd'hui :**
  - seuls les facteurs TOTP sont gérés par le site ; téléphone et WebAuthn doivent rester
    désactivés (supabase/config.jsonc) tant que l'étape MFA n'est pas revue ;
  - `sign_in_succeeded` est journalisé dès le premier facteur ; la réussite de l'étape MFA n'a
    pas d'événement propre (le journal ne distingue pas « mot de passe seul » de « connexion
    complète ») ;
  - la limite par IP de GoTrue sur la vérification MFA voit l'IP du serveur web : c'est un plafond
    global, épuisable par quelques comptes d'attaquant (étape MFA « indisponible » pour tous), à
    régler pour la bêta privée (étape 9) ;
  - l'email « facteur inconnu retiré » part pendant la connexion : un SMTP lent peut la retarder
    (au plus environ 15 s).
- **Codes de secours en clair.** Ils ne transitent qu'une fois, dans la réponse de l'action
  d'activation. Ils ne sont ni stockés, ni journalisés, ni renvoyés.
- **Erreurs pendant l'activation ou le retrait :**
  - si l'enregistrement des codes échoue après la vérification, le facteur est retiré : la MFA
    n'est pas activée ;
  - si l'API admin échoue après la consommation d'un code, ce code est perdu : le titulaire
    réessaie avec un autre.
- **Retour arrière de la migration.** Il reconstruit `audit.audit_action` sans
  `mfa_recovery_code_used`. Il refuse de s'exécuter si le journal contient déjà cet événement.
- **Écriture de `mfa_factor_enrolled`.** Cet événement est écrit par la base
  (`register_mfa_enrollment`) ; le serveur ne peut plus l'écrire.
- **Nouvelles dépendances :**
  - `nodemailer` (serveur, aucune dépendance indirecte) ;
  - `@noble/hashes` en dépendance de test du web, pour le calcul TOTP des tests e2e (le HMAC
    vient de la bibliothèque, le code ne fait que le protocole public).
- **Déconnexion de tous les appareils.** Elle est disponible dans les réglages et prévient le
  titulaire par email.
