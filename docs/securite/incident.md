# Procédure de réponse aux incidents

Étape 8c, partie 2 (specs § 7, Revues humaines : « Procédure de réponse aux incidents documentée (qui
prévenir, comment révoquer, notification CNIL sous 72 h) »). Vaut pour l'alpha (instance Scaleway
« dev », Supabase Cloud Paris) et la bêta ; à relire à chaque changement d'hébergement.

Responsable de traitement et d'astreinte : **Thibaut** (seul exploitant). Toute personne qui découvre
un incident le prévient d'abord, puis suit cette page.

> Règle d'or : **noter l'heure de découverte** (le délai CNIL de 72 h court à partir de là), ne rien
> effacer, et ne jamais copier de donnée personnelle (email, IP, contenu) dans un ticket, un chat ou
> ce dépôt. Les requêtes de cette page ne renvoient que des identifiants, des empreintes et des
> nombres.

## 1. Ce qui déclenche cette procédure

- Un email « Lueur : alerte d'exploitation » (ADR 0040) : pic d'échecs de connexion, de
  téléchargements ou de refus d'accès avant la date.
- Un signalement de vulnérabilité (`/.well-known/security.txt` → avis de sécurité GitHub du dépôt).
- Un comportement observé : site modifié, secret publié par erreur (dépôt, capture, message),
  journal technique anormal (`key_set_conflict`, `internal_route_refused` en rafale…), message d'un
  utilisateur (« je n'ai pas fait ça »).
- Un incident chez un sous-traitant (Supabase, Scaleway, Scaleway TEM) annoncé par eux.

## 2. Gravité

| Niveau | Exemples                                                                                                                                                      | Délai de réaction |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **G1** | Secret `service_role`, secret JWT ou mot de passe de la base exposé ; accès non autorisé à la base ou au stockage ; site modifié                              | immédiat          |
| **G2** | Compte d'un utilisateur pris par un tiers ; faille exploitable signalée, non encore exploitée ; secret secondaire exposé (SMTP, `LUEUR_SERVER_SECRET`, VAPID) | dans la journée   |
| **G3** | Alerte d'exploitation sans compte compromis (essai de mots de passe en masse bloqué par les compteurs, refus en série) ; panne sans fuite                     | dans les 72 h     |

Rappel de ce que le chiffrement de bout en bout change (règle 1 du CLAUDE.md) : photos, légendes,
titres et clés privées ne sont **jamais** en clair sur le serveur. Une fuite de la base ou du
stockage expose des fichiers chiffrés, des clés publiques et des métadonnées (comptes, emails, dates,
qui envoie à qui, cases vues), **pas** le contenu. C'est pris en compte à l'évaluation (§ 5) et à la
décision de prévenir les personnes (§ 6).

## 3. Qui prévenir

| Qui                             | Quand                                                                      | Comment                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Thibaut (responsable)           | toujours, en premier                                                       | directement                                                                                                                   |
| **CNIL**                        | violation de données personnelles, sauf risque improbable (§ 6), sous 72 h | téléservice de notification des violations : <https://notifications.cnil.fr/notifications/index>                              |
| Personnes concernées            | risque élevé pour elles (§ 6)                                              | email depuis l'adresse habituelle, modèle du § 6                                                                              |
| Supabase (base, Auth, stockage) | incident sur la base, l'authentification, le stockage ou les clés d'API    | support du tableau de bord Supabase (projet concerné) ; failles de Supabase : <https://supabase.com/.well-known/security.txt> |
| Scaleway (instance, TEM, bêta)  | instance « dev », emails (TEM), conteneurs de la bêta                      | console Scaleway, Support → tickets ; abus : <https://www.scaleway.com/fr/contact-abuse/>                                     |
| GitHub                          | dépôt, Actions, secret publié dans le dépôt                                | avis de sécurité du dépôt ; suppression d'un secret de l'historique : support GitHub                                          |
| Auteur d'un signalement         | accusé de réception sous 72 h, puis à la correction                        | dans l'avis de sécurité GitHub qu'il a ouvert                                                                                 |

## 4. Confinement : arrêter les dégâts

Faire seulement ce que la situation exige ; chaque geste est noté (heure, quoi, pourquoi) pour le
compte rendu (§ 7).

### 4.1 Couper le site (G1)

```sh
ssh -i ~/.ssh/scaleway_dev root@78.232.60.241
cd /opt/lueur && docker compose stop       # le site ne répond plus
systemctl stop lueur-dispatch.timer lueur-maintenance.timer
```

Remise en route : `docker compose start` et `systemctl start` des deux minuteries (ou
`bash infra/alpha/deploy.sh` depuis un poste, après correction). Ne pas toucher au Caddy de
l'instance, partagé avec d'autres projets.

### 4.2 Fermer les inscriptions

Tableau de bord Supabase → Authentication → Sign In / Providers → désactiver « Allow new users to
sign up » (équivalent de `enable_signup = false` dans `supabase/config.jsonc`). Les comptes existants
continuent de fonctionner.

### 4.3 Déconnecter un compte, ou le bloquer

Requêtes prêtes dans [`supabase/snippets/incident-confinement.sql`](../../supabase/snippets/incident-confinement.sql)
(SQL Editor du projet, ou `psql`) :

- **déconnecter tous les appareils d'un compte** : suppression de ses sessions Supabase Auth. L'accès
  aux données s'arrête **immédiatement** : chaque lecture exige une session liée à un appareil actif
  (`private.current_session_is_active_device`), et l'appareil est détaché par la clé étrangère. Le
  jeton déjà émis expire en 15 minutes au plus (`jwt_expiry`), mais il ne donne plus accès à rien ;
- **bloquer le compte** (plus de nouvelle connexion) : `banned_until` dans Supabase Auth, ou
  tableau de bord → Authentication → Users → le compte → « Ban user ». Levée : même endroit ;
- **déconnecter tout le monde** : même requête sans filtre de compte (incident G1 sur
  l'authentification). Les utilisateurs se reconnectent ; leurs appareils restent vérifiés après
  reconnexion selon les règles habituelles (ADR 0008).

Le titulaire d'un compte peut aussi tout faire lui-même depuis ses réglages (« Déconnecter tous les
appareils », révocation d'un appareil, retrait d'une passkey) : à lui conseiller en premier si
c'est son compte qui est pris.

### 4.4 Changer les secrets

Un secret exposé est **changé**, jamais seulement retiré de l'endroit où il a fuité. Ordre conseillé
pour un G1 : base, puis JWT et clés d'API, puis le reste.

| Secret                                                       | Où il vit                                                                                                               | Comment le changer                                                                                                                                           | Effet du changement                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mot de passe de la base                                      | Supabase (projet)                                                                                                       | tableau de bord → Project Settings → Database → réinitialiser le mot de passe                                                                                | les scripts qui s'y connectent (CLI, `bascule-paris.sh`) doivent recevoir le nouveau                                                                                                                                                                             |
| Secret JWT, clés `anon` et `service_role` (`SUPABASE_*_KEY`) | Supabase (projet) ; copie dans `/opt/lueur/runtime.conf` ; l'Edge Function `reveal-item` reçoit les siennes de Supabase | tableau de bord → Project Settings → API (ou JWT Keys) → nouveau secret / nouvelles clés, puis mise à jour de `runtime.conf` et `bash infra/alpha/deploy.sh` | **tout le monde est déconnecté** ; le site est hors service entre le changement et le redéploiement                                                                                                                                                              |
| `LUEUR_SERVER_SECRET`                                        | `/opt/lueur/runtime.conf`                                                                                               | nouveau secret de 32 octets en base64 (`openssl rand -base64 32`), puis redéploiement                                                                        | compteurs de tentatives remis à zéro ; empreintes d'IP du journal non rapprochables des anciennes ; cookies « appareil connu » à refaire ; **codes de secours MFA de tous les comptes invalides** : prévenir les comptes qui ont la MFA de régénérer leurs codes |
| `LUEUR_NOTIFICATION_DISPATCH_SECRET` (routes internes)       | `/opt/lueur/runtime.conf` (lu aussi par les unités systemd)                                                             | nouvelle valeur (forme dans `environment.ts`), redéploiement                                                                                                 | aucun pour les utilisateurs                                                                                                                                                                                                                                      |
| Identifiant et mot de passe SMTP                             | Scaleway TEM ; `/opt/lueur/runtime.conf` ; SMTP de Supabase Auth (tableau de bord → Authentication → SMTP)              | console Scaleway → TEM → nouveaux identifiants ; mettre à jour les deux endroits                                                                             | emails suspendus entre les deux mises à jour                                                                                                                                                                                                                     |
| Clés VAPID (`LUEUR_VAPID_*`)                                 | `/opt/lueur/runtime.conf`                                                                                               | nouvelle paire (commande du README), redéploiement                                                                                                           | les abonnements push existants ne reçoivent plus rien : chacun réactive les notifications de l'app                                                                                                                                                               |
| Clé SSH de l'instance                                        | poste de Thibaut ; `authorized_keys` de l'instance                                                                      | nouvelle paire, remplacer dans `authorized_keys`, retirer l'ancienne                                                                                         | aucun                                                                                                                                                                                                                                                            |
| Accès aux consoles (Supabase, Scaleway, GitHub)              | comptes de Thibaut, MFA activée                                                                                         | changer le mot de passe, révoquer les sessions et jetons d'accès personnels, vérifier les membres et les clés                                                | aucun                                                                                                                                                                                                                                                            |

Jamais de secret dans un ticket, un commit, une capture ou ce dépôt (règles 5 et 11 ; gitleaks
bloque la CI).

## 5. Évaluer : que s'est-il passé, pour qui

Requêtes prêtes dans [`supabase/snippets/incident-evaluation.sql`](../../supabase/snippets/incident-evaluation.sql).
Elles lisent le journal de sécurité (`audit.audit_log`, conservé selon `private.audit_retention()`),
les compteurs de tentatives et les signaux de l'ADR 0040. Aucune ne renvoie d'email ni d'IP en
clair : le journal ne contient que des identifiants de compte et des empreintes d'IP (BLAKE2b à clé),
comparables entre elles tant que `LUEUR_SERVER_SECRET` n'a pas changé.

Questions à trancher, par écrit :

1. **Quoi** : quelles données (comptes, emails, métadonnées, fichiers chiffrés, clés publiques,
   sauvegardes de clés chiffrées) ? Contenu en clair : non, sauf compromission d'un appareil ou
   d'une phrase de récupération.
2. **Qui** : quels comptes (identifiants) ? combien ?
3. **Quand** : début, découverte, fin.
4. **Comment** : faille, secret, compte pris, sous-traitant ?
5. **Encore en cours ?** Si oui, retour au § 4.

## 6. Notifier

### CNIL (article 33 du RGPD)

Toute violation de données personnelles est **notifiée sous 72 h** après sa découverte, **sauf** si
elle est « peu susceptible d'engendrer un risque » pour les personnes. Dans le doute, notifier :
une notification peut être complétée plus tard (notification initiale, puis complémentaire). Toute
violation, notifiée ou non, est inscrite au registre des violations (compte rendu du § 7, conservé
hors du dépôt).

Éléments demandés : nature de la violation, catégories et nombre approximatif de personnes et
d'enregistrements, conséquences probables, mesures prises ou envisagées, contact (Thibaut).

### Personnes concernées (article 34)

À prévenir **sans tarder** si le risque pour elles est élevé (par exemple : emails et liens
d'invitation exposés, compte pris). Exception prévue par l'article 34 : des données rendues
incompréhensibles par le chiffrement, si la clé n'est pas compromise. C'est le cas des photos,
légendes et titres de Lueur ; ce n'est pas le cas des emails ni des métadonnées.

Modèle (aucun contenu, aucun lien, comme tous les emails de Lueur, règle 10) :

> Objet : Lueur : information de sécurité concernant votre compte
>
> Bonjour,
>
> Le [date], nous avons découvert un incident de sécurité qui concerne votre compte Lueur :
> [description en une phrase, sans détail technique exploitable]. Vos photos, légendes et titres
> restent chiffrés de bout en bout : ils n'étaient pas lisibles par la personne à l'origine de
> l'incident.
>
> Ce que nous avons fait : [mesures]. Ce que nous vous conseillons : ouvrez Lueur en tapant vous-même
> son adresse dans votre navigateur, changez votre mot de passe et vérifiez vos appareils connectés
> [et régénérez vos codes de secours].
>
> Pour toute question : [adresse de contact].
>
> L'équipe Lueur

## 7. Après l'incident : compte rendu

Dans les 7 jours, hors du dépôt s'il contient des identifiants (sinon une issue privée ou un avis de
sécurité GitHub) :

```markdown
# Incident AAAA-MM-JJ : titre court

- Gravité : G1 | G2 | G3
- Découverte : date et heure (UTC), par qui, comment
- Début et fin estimés :
- Données et personnes concernées : catégories, nombre
- Chronologie : heure, geste, auteur
- Cause :
- Notification CNIL : oui (date, numéro) | non (pourquoi le risque est improbable)
- Information des personnes : oui (date) | non (pourquoi)
- Corrections : PR, ADR, secrets changés
- Ce qui a bien marché, ce qui a manqué (sans recherche de coupable)
- Actions de suite : qui, quand
```

Puis : correction par PR (avec tests de non-régression, règle 14), mise à jour de cette page si un
geste a manqué ou était faux.

## 8. Exercice à blanc

Une fois par trimestre, et à chaque changement d'hébergement, en **local** (`pnpm dev`, jamais en
production) :

1. lancer les requêtes de `incident-evaluation.sql` sur la base locale (`psql` sur le port local de
   Supabase) et vérifier qu'elles répondent ;
2. créer un compte de test, le connecter, puis lui appliquer `incident-confinement.sql` : vérifier
   que la page suivante redemande la connexion, puis lever le blocage ;
3. relire les tableaux des §§ 3 et 4.4 : contacts, emplacements des secrets, liens ;
4. noter la date de l'exercice et les écarts ci-dessous.

| Date       | Où    | Résultat                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-07 | local | `incident-evaluation.sql` : les 9 requêtes répondent (compte, empreinte d'IP et période réels de la base locale). `incident-confinement.sql` : blocs A à C appliqués à un compte de test (sessions supprimées, compte bloqué puis débloqué), bloc D sans effet tant qu'il reste commenté. Non vérifié dans le navigateur : la redemande de connexion (étape 2), à faire au prochain exercice. |
