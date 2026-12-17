# 0027. Phrase de récupération : expliquée, et notable « plus tard »

- Statut : accepté (demande de Thibaut du 2026-12-01, à l'essai de l'alpha ; détails décidés par
  Claude). Modifié par l'[ADR 0045](0045-passkey-par-defaut.md) : sur un appareil qui gère les
  passkeys, la passkey est proposée d'abord et la phrase est mise de côté comme « plus tard ».
  « Plus tard » (D2) supprimé par l'[ADR 0046](0046-kit-de-secours.md) : kit de secours
  obligatoire ; la page de la phrase reste pour les comptes créés avant.
- Date : 2026-12-01

## Contexte

À l'inscription, la création des clés impose de noter 12 mots puis d'en ressaisir 3 (décision du
2026-11-29, ADR 0011). En essayant l'alpha, Thibaut trouve ce passage trop lourd, et peu expliqué.

Rôle réel de la phrase : elle chiffre la sauvegarde des clés gardée par le serveur (Argon2id,
ADR 0007). Elle ne sert que pour **retrouver ses clés sur un nouvel appareil** quand aucun appareil
déjà vérifié n'est à portée (un appareil vérifié peut en ajouter un autre sans elle, ADR 0012).
Sans phrase et sans appareil vérifié, les photos reçues sont perdues : personne, pas même Lueur, ne
peut les rouvrir.

Les messageries (WhatsApp, Signal) rendent cette étape facultative au démarrage et la rappellent
ensuite. Une sauvegarde par passkey (WebAuthn PRF) supprimerait les mots ; c'est un chantier à part,
décidé par Thibaut le 2026-12-01 pour après l'alpha, avant la bêta (ADR à venir).

## Décision

### D1. Expliquer à quoi sert la phrase

L'écran de la phrase dit, avant les mots : « Ces 12 mots servent à retrouver vos clés, donc vos
photos, sur un nouvel appareil (téléphone changé, navigateur effacé). Lueur ne peut pas les
retrouver pour vous. »

### D2. « Plus tard » : la phrase reste sur cet appareil jusqu'à ce qu'elle soit notée

- Un bouton « Plus tard » termine l'inscription sans ressaisie. La sauvegarde chiffrée est publiée
  comme aujourd'hui (même phrase).
- La phrase est gardée **dans le coffre local de cet appareil**, chiffrée comme les clés privées
  (IndexedDB, clé AES-GCM non extractable, `packages/crypto/web`), dans un emplacement dédié
  « phrase à noter ». Pourquoi c'est acceptable : quiconque peut lire le coffre de cet appareil a
  déjà les clés privées ; la phrase ne lui donne rien de plus. Elle n'est jamais envoyée au
  serveur.
- Tant que cet emplacement existe, un bandeau « Notez votre phrase de récupération » s'affiche dans
  l'espace, les calendriers, les reçus et les contacts ; il mène à la même page de la phrase (affichage, ressaisie de
  3 mots). Une fois la ressaisie réussie, l'emplacement est **effacé** du coffre.
- Afficher la phrase notée « plus tard » exige une session à jour (étape MFA) sur cet appareil
  vérifié, comme toute page de l'espace.

## Alternatives écartées

- **Supprimer la phrase** : perdre le navigateur ferait perdre toutes les photos reçues.
- **Une phrase plus courte** : la sécurité de la sauvegarde face au serveur en dépend directement.
- **Ne plus garder la phrase après « Plus tard »** (et en générer une nouvelle plus tard) :
  il faudrait republier une nouvelle sauvegarde, donc une nouvelle fonction en base ; garder la
  phrase dans le coffre est plus simple et n'affaiblit rien.

## Conséquences

- Risque assumé : perdre ce navigateur avant d'avoir noté la phrase fait perdre l'accès aux photos
  (sauf autre appareil déjà vérifié). Le bandeau le rappelle.
- Nouvel emplacement dans le coffre local (`packages/crypto/web`) : signalé dans la PR (règle 6).
- Se connecter sur un nouvel appareil **sans phrase ni appareil vérifié**, en recommençant avec de
  nouvelles clés (comme WhatsApp), reste impossible : c'est une rotation des clés du compte, avec
  ses propres risques (un tiers qui a le mot de passe et l'email), à décider dans un ADR à part.

## Relecture de sécurité (2026-12-01)

- Déconnexion « appareil partagé » avec une phrase non notée : elle efface la phrase avec les clés ;
  une confirmation explicite prévient de la perte, avec un lien pour la noter d'abord (N1).
- La phrase n'est effacée du coffre que si elle est prouvée périmée (clés actives d'un autre jeu) ;
  jamais quand les clés actives manquent (N2).
- **Avant la bêta** : redemander le mot de passe (ou une étape MFA récente) avant de réafficher la
  phrase, contre un tiers devant une session ouverte (N3).
