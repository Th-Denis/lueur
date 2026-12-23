# Décisions d'architecture (ADR)

Chaque décision structurante du projet est consignée ici (CLAUDE.md, « Façon de travailler »).
Un ADR accepté ne se réécrit pas : une nouvelle décision crée un nouvel ADR qui le remplace.

| N°                                                          | Décision                                                                        | Statut                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [0001](0001-monorepo-pnpm-turborepo.md)                     | Monorepo pnpm et Turborepo, cryptographie isolée                                | Accepté                                                       |
| [0002](0002-versions-et-chaine-approvisionnement.md)        | Versions des outils et politique de chaîne d'approvisionnement                  | Accepté                                                       |
| [0003](0003-uuid-v7-fonction-sql.md)                        | UUID v7 générés par une fonction SQL                                            | Accepté                                                       |
| [0004](0004-nonce-csp-web-crypto.md)                        | Nonce CSP généré avec Web Crypto plutôt que libsodium                           | Accepté                                                       |
| [0005](0005-outils-securite-ci.md)                          | Outils de sécurité de la CI                                                     | Accepté                                                       |
| [0006](0006-droits-par-defaut-et-retours-arriere.md)        | Aucun droit par défaut en base et retours arrière vérifiés                      | Accepté                                                       |
| [0007](0007-format-cryptographique-v1.md)                   | Format cryptographique v1 et bibliothèques libsodium                            | Accepté                                                       |
| [0008](0008-schema-comptes-cles-appareils.md)               | Schéma des comptes, des clés et des appareils                                   | Accepté                                                       |
| [0009](0009-authentification-web-serveur.md)                | Authentification web côté serveur et cryptographie du serveur                   | Accepté                                                       |
| [0010](0010-mfa-codes-de-secours-et-alertes.md)             | MFA TOTP, codes de secours, réglages de sécurité et alertes                     | Accepté                                                       |
| [0011](0011-cles-web-coffre-local-et-defi-signe.md)         | Clés sur le web : coffre local, phrase de récupération et défi signé            | Accepté (complété par 0024 et 0027)                           |
| [0012](0012-gestion-des-appareils-et-reauthentification.md) | Gestion des appareils et réauthentification sans nouvelle session               | Accepté                                                       |
| [0013](0013-contacts-et-invitations.md)                     | Contacts et invitations                                                         | Accepté (remplacé en partie par 0023, D2)                     |
| [0014](0014-design-system-piste-a.md)                       | Design system : piste A, jetons partagés et Tailwind 4                          | Accepté                                                       |
| [0015](0015-calendriers-items-stockage.md)                  | Calendriers, items, clés d'items et stockage des fichiers chiffrés              | Accepté (remplacé en partie par 0017, D3)                     |
| [0016](0016-ecrans-calendriers-web.md)                      | Écrans web des calendriers et des destinataires                                 | Accepté                                                       |
| [0017](0017-envoi-des-photos-web.md)                        | Envoi des photos chiffrées depuis le web                                        | Accepté                                                       |
| [0018](0018-revelation-et-urls-signees.md)                  | Révélation des photos : Edge Function, URL signées et gel définitif             | Accepté                                                       |
| [0019](0019-vue-destinataire-web.md)                        | Vue destinataire, ouverture des photos et aperçu de l'expéditeur                | Accepté (remplacé en partie par 0038, D1 ; complété par 0042) |
| [0020](0020-notifications-email.md)                         | Notifications du jour de révélation par email (étape 7b-1)                      | Accepté (complété par 0030)                                   |
| [0021](0021-notifications-web-push.md)                      | Notifications web push sans contenu (étape 7b-2)                                | Accepté (complété par 0029 et 0030)                           |
| [0022](0022-hygiene-des-donnees.md)                         | Hygiène des données : purges planifiées et nettoyage du stockage (étape 8a)     | Accepté                                                       |
| [0023](0023-emails-plafond-et-invitations-differees.md)     | Emails : plafond commun des alertes et email d'invitation différé (étape 8b-1)  | Accepté                                                       |
| [0024](0024-recuperation-preuve-email.md)                   | Récupération : la preuve par email passe les limites d'un tiers (étape 8b-2)    | Accepté                                                       |
| [0025](0025-hebergement-alpha.md)                           | Hébergement de l'alpha : l'instance existante et Supabase Cloud                 | Accepté                                                       |
| [0026](0026-vue-recue-unifiee.md)                           | Vue unifiée des calendriers reçus et gestion en grille du mois                  | Accepté (modifié par 0038, D1 ; complété par 0042)            |
| [0027](0027-phrase-de-recuperation-plus-tard.md)            | Phrase de récupération : expliquée, et notable « plus tard »                    | Accepté (D2 remplacée par 0046)                               |
| [0028](0028-interface-app-mobile.md)                        | Interface « application mobile » : navigation, boutons-icônes, logo             | Accepté (D6 modifiée par 0029)                                |
| [0029](0029-service-worker-installation-hors-ligne.md)      | Service worker : installation en un geste et page hors ligne                    | Accepté                                                       |
| [0030](0030-pastille-et-push-en-priorite.md)                | Pastille sur l'icône et notifications de l'app en priorité                      | Accepté                                                       |
| [0031](0031-app-installee-session-copiee.md)                | Application installée sur iPhone : quitter la session copiée de Safari          | Accepté                                                       |
| [0032](0032-sauvegarde-des-cles-par-passkey.md)             | Sauvegarde des clés par passkey (WebAuthn PRF)                                  | Accepté                                                       |
| [0033](0033-photo-plein-ecran-et-editeur.md)                | Photo en plein écran avec zoom, et petit éditeur avant chiffrement              | Accepté                                                       |
| [0034](0034-moins-d-allers-retours-et-squelettes.md)        | Pages plus rapides : moins d’allers-retours vers Supabase, et squelettes        | Accepté                                                       |
| [0035](0035-appareil-photo-lueur.md)                        | Appareil photo intégré à Lueur (minuteur, proportions, caméra avant)            | Accepté                                                       |
| [0036](0036-reactions-sur-les-photos.md)                    | Réactions sur une photo reçue : emoji et mot, lisibles du seul expéditeur       | Accepté                                                       |
| [0037](0037-videos-courtes.md)                              | Vidéos courtes chiffrées en un bloc, métadonnées neutralisées sur l'appareil    | Accepté                                                       |
| [0038](0038-cases-vues-et-pastilles.md)                     | Cases déjà vues en base, pastilles « à voir » et actualisation en arrière-plan  | Accepté                                                       |
| [0039](0039-anti-automatisation-lectures.md)                | Anti-automatisation des lectures authentifiées                                  | Accepté                                                       |
| [0040](0040-alertes-comportements-anormaux.md)              | Alertes sur comportements anormaux                                              | Accepté                                                       |
| [0041](0041-emails-mis-en-forme.md)                         | Emails mis en forme, gabarit commun                                             | Accepté                                                       |
| [0042](0042-transitions-visionneuse.md)                     | Transitions douces de la visionneuse, ouverture seule d'une case déjà vue       | Accepté                                                       |
| [0043](0043-scan-zap.md)                                    | Scan dynamique OWASP ZAP en CI (étape 8d-1)                                     | Accepté                                                       |
| [0044](0044-tests-de-charge.md)                             | Tests de charge k6 de la copie de la CI (étape 8d-2)                            | Accepté                                                       |
| [0045](0045-passkey-par-defaut.md)                          | Passkey proposée par défaut à l'inscription, phrase en secours                  | Accepté (D2 à D4 remplacées par 0046)                         |
| [0046](0046-kit-de-secours.md)                              | Kit de secours obligatoire à l'inscription, fin du « Plus tard »                | Accepté                                                       |
| [0047](0047-ajout-appareil-par-qr-code.md)                  | Ajout d'un appareil par QR code depuis un appareil vérifié                      | Accepté                                                       |
| [0048](0048-pastilles-coherentes.md)                        | Pastilles cohérentes : la forme dit ce que c'est, la couleur de quel calendrier | Accepté                                                       |
| [0049](0049-suppression-du-compte.md)                       | Suppression du compte depuis l'application                                      | Accepté                                                       |
| [0050](0050-duree-des-sessions.md)                          | Durée des sessions : 30 jours d'inactivité, 90 jours au plus, imposés en base   | Accepté                                                       |
| [0051](0051-quota-de-volume.md)                             | Quota de volume livré par compte et alerte de sortie de données                 | Accepté                                                       |
| [0052](0052-revelation-reservee-au-serveur.md)              | Edge Function de révélation réservée au serveur du site                         | Accepté                                                       |
| [0053](0053-opentofu.md)                                    | OpenTofu pour décrire l'infrastructure, état chiffré                            | Accepté                                                       |
| [0054](0054-hebergement-beta.md)                            | Hébergement de la bêta : une instance Scaleway dédiée                           | Accepté                                                       |
| [0055](0055-sauvegardes-chiffrees-beta.md)                  | Sauvegardes chiffrées de la bêta, avec age                                      | Accepté                                                       |
| [0056](0056-copie-verrouillee-du-journal.md)                | Copie verrouillée du journal de sécurité                                        | Accepté                                                       |
| [0057](0057-surveillance-cockpit.md)                        | Journaux et alertes de la bêta dans Cockpit                                     | Accepté                                                       |

## Modèle

```markdown
# NNNN. Titre de la décision

- Statut : proposé | accepté | remplacé par NNNN
- Date : AAAA-MM-JJ

## Contexte

## Décision

## Alternatives écartées

## Conséquences
```
