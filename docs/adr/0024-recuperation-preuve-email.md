# 0024. Récupération : la preuve par email passe les limites d'un tiers (étape 8b-2)

- Statut : accepté (décisions prises en autonomie par Claude le 2026-12-01, selon la consigne de
  Thibaut du 2026-11-29 : options recommandées, consignées ici)
- Date : 2026-12-01

## Contexte

L'ADR 0011 (Conséquences) a reporté au durcissement deux limites du parcours de récupération,
toutes deux ouvertes à un tiers qui connaît le mot de passe :

1. **Reprise refusée pendant la fenêtre d'une heure.** `public.reset_abandoned_signup` refuse
   la reprise tant que la fenêtre d'amorçage est ouverte. Un tiers qui publie son propre jeu de
   clés dans l'heure suivant la confirmation de l'email empêche donc le titulaire alerté de
   l'effacer avant la fin de l'heure ; pendant ce temps, il peut vérifier son appareil, ce qui
   ferme la reprise pour de bon. Le même refus permet aussi au tiers, après une reprise, de fermer
   la session de preuve du titulaire (déconnexion générale) : la fenêtre rouverte lui est
   réservée, mais une nouvelle reprise est refusée pendant une heure.
2. **Déni de service par la limite des appareils** (relecture 3c-2, N3). Toute connexion
   enregistre un appareil, et la base refuse au-delà de 10 nouveaux appareils par 24 h et de 20
   appareils actifs. Un tiers qui se connecte en boucle épuise ces limites : la connexion du
   titulaire par lien échoue (`device_limit_reached`).

L'ADR 0011 suggérait, pour le point 2, de ne pas compter les appareils jamais vérifiés et sans
session. Écarté (voir plus bas) : un tiers pourrait alors se connecter puis se déconnecter en
boucle sans limite, et remplir le journal de sécurité.

Ce qui distingue le titulaire du tiers, dans les deux cas : **la preuve par email**. Une session
ouverte par un lien magique ou un code email (`otp`, `magiclink` dans `auth.mfa_amr_claims`)
prouve l'accès à la boîte du titulaire ; le mot de passe seul ne le prouve pas.

## Décision

### D1. La reprise est permise pendant la fenêtre, avec la preuve par email

- `reset_abandoned_signup` ne refuse plus une fenêtre d'amorçage encore ouverte. Restent exigés,
  vérifiés en base : une preuve par email de moins de 10 minutes sur la session qui demande, et
  **aucun appareil jamais vérifié** sur le compte.
- La fenêtre rouverte reste réservée à cette session : un tiers ne peut pas en profiter.
- Pourquoi c'est sûr : la condition retirée n'était qu'une commodité (« pendant l'heure,
  l'inscription normale suffit »). Quiconque a la preuve par email contrôle déjà le compte (il
  peut changer le mot de passe) ; un appareil vérifié ferme toujours la reprise, puisque des clés
  prouvées peuvent déjà chiffrer des photos.
- Effet : le titulaire alerté peut effacer tout de suite un jeu publié par un tiers, et
  recommencer une reprise dont la session de preuve a été fermée.

### D2. Une connexion prouvée par email n'est pas bloquée par la limite des nouveaux appareils

- Dans le trigger des appareils, une session prouvée par email (méthode `otp` ou `magiclink` de
  moins de 10 minutes) **n'est pas soumise à la limite de 10 nouveaux appareils par 24 h**, et
  le plafond d'appareils actifs passe pour elle de 20 à **25**.
- Les sessions ouvertes par mot de passe gardent les limites actuelles, inchangées : la boucle de
  connexions d'un tiers reste bornée. Les appareils créés par une session prouvée comptent
  ensuite dans ces limites pour les sessions par mot de passe.
- Seules les méthodes `otp` et `magiclink` valent preuve ; un code TOTP récent n'en est pas une.
  `recovery` (lien de réinitialisation) et `email/signup` (confirmation d'inscription) prouvent
  aussi l'accès à la boîte, mais restent volontairement exclues : liste fermée la plus courte,
  qu'un test fige méthode par méthode (relecture 8b-2, N2).
  La preuve est lue par une seule fonction privée, `private.session_has_recent_email_proof`,
  partagée par la reprise et le trigger des appareils.
- Pourquoi c'est borné : seule la personne qui a la boîte peut ouvrir une session par lien ou
  code. Sur le chemin du site, la demande consomme le compteur `magic_link` (3 par heure et par
  email, 10 par heure et par IP). La borne qui vaut dans tous les cas est celle de GoTrue (un
  email par minute et par compte, 30 vérifications par 5 minutes et par IP) : la clé anon n'est
  connue que du serveur web (ADR 0009), mais `/auth/v1/otp` et `/auth/v1/verify` restent
  joignables par qui la connaîtrait (relecture 8b-2, N1). **À faire avec le proxy de l'ADR 0010**
  (avant l'application mobile, étape 10, et toute bêta publique) : ajouter ces deux routes à son
  filtrage. Ce n'est pas un prérequis de la bêta privée : la clé anon y reste sur le serveur.
- Une fois connecté par lien, le titulaire change son mot de passe, ce qui ferme les autres
  sessions (`secure_password_change`) et rend leurs appareils inutilisables ; il peut aussi les
  révoquer depuis ses réglages une fois son appareil vérifié.

## Alternatives écartées

- **Ne pas compter les appareils jamais vérifiés et sans session** (piste de l'ADR 0011) : une
  connexion par mot de passe suivie d'une déconnexion laisserait un appareil détaché, plus compté ;
  la boucle deviendrait illimitée (lignes d'appareils et journal de sécurité).
- **Révoquer les appareils non vérifiés des autres sessions à chaque connexion par lien** : ferait
  aussi tomber une vérification en cours du titulaire sur un autre navigateur ; la reprise (D1) et
  le changement de mot de passe le font déjà quand c'est voulu.
- **Supprimer le plafond de 20 pour les sessions prouvées** : aucun plafond du tout ne serait
  plus garanti ; 25 laisse au titulaire une marge de 5 appareils au-dessus de ce qu'un tiers peut
  remplir.

## Conséquences

- La page de reprise ne dit plus « attendez la fin de l'heure » : la reprise est possible dès que
  le lien est ouvert.
- Les deux limites de l'ADR 0011 sont levées ; l'ADR 0011 n'est pas réécrit, l'index le signale.

## Limites assumées

- **Appareil vérifié par un tiers** : inchangé. Si un tiers publie ET vérifie son jeu avant que le
  titulaire agisse, la reprise reste fermée ; le titulaire passe par le support (ADR 0011).
- **Le titulaire peut se bloquer lui-même** (relecture 8b-2, N4) : les appareils créés par ses
  connexions par lien comptent dans la limite des 24 h des connexions par mot de passe. Plus de
  10 connexions par lien en 24 h bloquent donc ses connexions par mot de passe jusqu'au
  lendemain ; la connexion par lien reste possible.
- **Plafond de 25** : un titulaire dont un tiers a rempli les 20 places et qui ouvre plus de 5
  sessions par lien sans changer son mot de passe est de nouveau bloqué. Le changement de mot de
  passe libère les places.
