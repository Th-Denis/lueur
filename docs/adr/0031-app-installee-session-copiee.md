# 0031. Application installée sur iPhone : quitter la session copiée de Safari

- Statut : accepté (bug constaté par Thibaut le 2026-12-01 ; correctif décidé par Claude, validé
  dans son principe par Thibaut : « déconnecter le compte de l'app au moment où il est créé »)
- Date : 2026-12-01

## Contexte

Sur iPhone, l'application ajoutée à l'écran d'accueil (ADR 0029) a son propre stockage, séparé de
Safari. À l'ajout, iOS y **copie les cookies** de Safari, mais **pas IndexedDB**. L'application
reçoit donc la même session Supabase que Safari et, la vérification de l'appareil étant liée à la
session (`private.session_has_verified_device`), le serveur la croit sur un appareil vérifié ; mais
son coffre local est vide. Chaque déchiffrement échoue : « Les clés de cet appareil sont
introuvables ».

Se déconnecter dans l'application règle le problème, mais la déconnexion révoque la session côté
serveur : Safari, qui partage cette session, est déconnecté aussi. Deux contextes qui partagent un
même jeton de rafraîchissement risquent en outre de se gêner à sa rotation.

## Décision

- Sur les pages qui ont besoin des clés (reçus, calendriers, contacts, compte), un composant client
  vérifie, **seulement dans l'application installée** (`display-mode: standalone`), que le coffre
  local contient les clés du compte. Les clés lues pour ce contrôle sont effacées de la mémoire
  aussitôt (`wipe` de `packages/crypto`).
- Coffre vide : l'action serveur `leaveCopiedSessionAction` **expire les cookies de session de
  l'application, sans appel à Supabase** : la session reste valable pour Safari. Puis renvoi vers
  `/connexion?app=nouvel-appareil`, qui explique qu'il faut se connecter une première fois dans
  l'app, que Safari reste connecté, et qu'il faut noter sa phrase dans Safari si elle ne l'est pas.
- La reconnexion crée une nouvelle session, donc un nouvel appareil : l'application retrouve ses
  clés par le parcours habituel d'un nouvel appareil (phrase de récupération ; passkey ensuite,
  voir le chantier à venir).

## Alternatives écartées

- **Déconnexion complète depuis l'application** : révoquerait aussi la session de Safari.
- **Détecter aussi dans un onglet ordinaire** : un coffre vide avec une session valide n'y arrive
  pas par copie (effacement des données du site : les cookies partent aussi) ; on garde le
  comportement existant.
- **Transférer les clés de Safari à l'application** : aucun canal entre les deux stockages sur
  iOS ; la passkey (trousseau iCloud, partagé) est la voie prévue pour éviter la phrase.

## Conséquences

- Aucune donnée ni session n'est révoquée par le correctif ; aucune modification de la base, des
  RLS ni de `packages/crypto`.
- La session copiée reste valable côté serveur jusqu'à son expiration normale (c'est celle de
  Safari). Limite (relecture, N3) : si l'app a déjà fait tourner le jeton de rafraîchissement
  avant le contrôle (ouverture plus de 15 minutes après la copie), la détection de réutilisation de
  Supabase peut révoquer toute la session, Safari compris ; d'où le texte « Safari reste en principe
  connecté ». C'est le sens prudent.
- Un seul renvoi par visite (`sessionStorage`) : pas de boucle si le coffre ne se remplissait pas
  après la reconnexion (relecture, N5).
- Plus tard (chantier passkey) : une méthode `KeyVault.hasActiveKeys` testera la présence des clés
  sans les déchiffrer (relecture, N2).
- E2e `copied-session.spec.ts` : copie des cookies dans un second contexte, affichage `standalone`
  simulé.
