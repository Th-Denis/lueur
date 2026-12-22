# Procédure de réponse aux incidents

Étape 8c, partie 2 (specs § 7, Revues humaines : « Procédure de réponse aux incidents documentée (qui
prévenir, comment révoquer, notification CNIL sous 72 h) »). Vaut pour l'alpha (instance Scaleway
« dev », Supabase Cloud Paris) et la bêta ; à relire à chaque changement d'hébergement.

Responsable de traitement et d'astreinte : **Thibaut** (seul exploitant). Toute personne qui découvre
un incident le prévient d'abord, puis suit cette page.

**Risque assumé : pas de suppléant.** Si Thibaut est injoignable, personne d'autre ne peut agir ; le
délai CNIL de 72 h court quand même. À revoir avant l'ouverture publique (désigner un suppléant avec
un accès d'urgence aux consoles).

> Règle d'or : **noter l'heure de découverte** (le délai CNIL de 72 h court à partir de là), ne rien
> effacer, et ne jamais copier de donnée personnelle (email, IP, contenu) dans un ticket, un chat ou
> ce dépôt. Les requêtes de cette page ne renvoient que des identifiants, des empreintes et des
> nombres.

## 1. Ce qui déclenche cette procédure

- Un email « Lueur : alerte d'exploitation » (ADR 0040, étape 8c-1) : pic d'échecs de connexion, de
  téléchargements ou de refus d'accès avant la date ; ou, depuis l'ADR 0051, volume livré anormal
  sur 24 h (catégorie « sortie de données », conduite au § 5.1).
- Un signalement de vulnérabilité (`/.well-known/security.txt` → avis de sécurité GitHub du dépôt).
- Un comportement observé : site modifié, secret publié par erreur (dépôt, capture, message),
  journal technique anormal (`key_set_conflict`, `internal_route_refused` en rafale…), message d'un
  utilisateur (« je n'ai pas fait ça »).
- Un incident chez un sous-traitant (Supabase, Scaleway, Scaleway TEM) annoncé par eux, ou une
  compromission de l'instance « dev », partagée avec d'autres projets.

## 2. Gravité

| Niveau | Exemples                                                                                                                                                                                                                                           | Délai de réaction |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **G1** | **Clés exposées** (§ 2.1) ; secret `service_role`, secret ou clé de signature JWT, mot de passe de la base exposé ; accès non autorisé à la base ou au stockage ; accès root à l'instance                                                          | immédiat          |
| **G2** | Compte d'un utilisateur pris par un tiers **sans** remise de clés ; faille exploitable signalée, non encore exploitée ; secret secondaire exposé (SMTP, `LUEUR_SERVER_SECRET`, secret des routes internes, secret d'appel de la révélation, VAPID) | dans la journée   |
| **G3** | Alerte d'exploitation sans compte compromis (essai de mots de passe en masse bloqué par les compteurs, refus en série) ; panne sans fuite                                                                                                          | dans les 72 h     |

### 2.1 Ce que le chiffrement de bout en bout protège, et ce qu'il ne protège pas

Photos, légendes, titres et clés privées ne sont **jamais** en clair sur le serveur (règle 1 du
CLAUDE.md). Une fuite de la **base ou du stockage seuls** expose des fichiers chiffrés, des
sauvegardes de clés chiffrées et des métadonnées, **pas** le contenu.

En revanche, le contenu doit être **considéré comme lu** dans ces cas, dits « clés exposées » :

- **site ou image modifiés** : un JavaScript servi par un attaquant peut lire les clés privées dans
  le navigateur de chaque utilisateur qui ouvre une page pendant l'attaque ;
- **compte pris avec remise de clés** : l'attaquant a fait vérifier un appareil ou s'est fait
  remettre la sauvegarde (événements `device_verified`, `key_backup_delivered`,
  `passkey_backup_delivered` à son initiative) ; il détient alors le jeu de clés du compte. **Aucune
  rotation des clés n'existe à ce jour** (ADR 0013, à venir) : tout contenu adressé à ce compte,
  passé et futur, reste lisible par lui (limite assumée, specs § 5) ;
- **appareil d'un utilisateur compromis**, ou phrase de récupération divulguée.

Conduite pour un compte pris avec remise de clés : bloquer le compte (§ 4.3), prévenir le titulaire
et les contacts qui lui envoient des photos (§ 6), et conseiller au titulaire de créer un nouveau
compte (nouvelles clés) puis de supprimer l'ancien, faute de rotation.

## 3. Qui prévenir

| Qui                             | Quand                                                                      | Comment                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Thibaut (responsable)           | toujours, en premier                                                       | directement                                                                                                                   |
| **CNIL**                        | violation de données personnelles, sauf risque improbable (§ 6), sous 72 h | téléservice de notification des violations : <https://notifications.cnil.fr/notifications/index>                              |
| Personnes concernées            | risque élevé pour elles (§ 6)                                              | email depuis l'adresse habituelle, modèle du § 6                                                                              |
| Supabase (base, Auth, stockage) | incident sur la base, l'authentification, le stockage ou les clés d'API    | support du tableau de bord Supabase (projet concerné) ; failles de Supabase : <https://supabase.com/.well-known/security.txt> |
| Scaleway (instance, TEM, bêta)  | instance « dev », emails (TEM), conteneurs de la bêta                      | console Scaleway, Support → tickets ; abus : <https://www.scaleway.com/fr/contact-abuse/>                                     |
| Autres projets de l'instance    | compromission de l'instance « dev »                                        | leurs responsables, directement                                                                                               |
| GitHub                          | dépôt, Actions, secret publié dans le dépôt                                | avis de sécurité du dépôt ; suppression d'un secret de l'historique : support GitHub                                          |
| Auteur d'un signalement         | accusé de réception sous 72 h, puis à la correction                        | dans l'avis de sécurité GitHub qu'il a ouvert                                                                                 |

## 4. Confinement : arrêter les dégâts

Faire seulement ce que la situation exige ; chaque geste est noté (heure, quoi, pourquoi) pour le
compte rendu (§ 7). **Avant tout redéploiement, conserver les preuves (§ 4.5).**

### 4.1 Couper le site (site ou image modifiés)

```sh
ssh -i ~/.ssh/scaleway_dev root@78.232.60.241
docker stop lueur-alpha-web-1                 # le site ne répond plus
systemctl stop lueur-dispatch.timer lueur-maintenance.timer
```

Pourquoi `docker stop` et pas `docker compose stop` : `compose.yaml` exige `LUEUR_IMAGE_TAG`, qui
n'existe que pendant `deploy.sh` ; sans elle, toute commande `docker compose` échoue. Pour une
commande `docker compose` (journaux, état), la préfixer : `LUEUR_IMAGE_TAG=incident docker compose -f
/opt/lueur/compose.yaml logs web` (la valeur importe peu hors démarrage).

Remise en route, après correction : `bash infra/alpha/deploy.sh` depuis un poste (ou
`docker start lueur-alpha-web-1` et `systemctl start` des deux minuteries si l'image est saine). Ne
pas toucher au Caddy de l'instance, partagé avec d'autres projets.

**Couper le site ne coupe pas Supabase** : l'API de données, l'authentification, le stockage et
l'Edge Function `reveal-item` restent joignables directement, avec la clé `anon` (publique par
nature) ou une clé `service_role` volée. Pour un accès non autorisé à la base : § 4.4 d'abord
(rotation), et au besoin, dans le tableau de bord Supabase, mettre le projet en pause (si le plan le
permet) ou désactiver l'API de données et la fonction `reveal-item` le temps de la rotation.

**Instance « dev » compromise (accès root)** : tous les secrets de `/opt/lueur/runtime.conf` et
`/opt/lueur/internal-header` sont à changer (§ 4.4), l'instance est à reconstruire à partir d'une
image propre, et les autres projets qui la partagent sont prévenus (§ 3).

### 4.2 Fermer les inscriptions

Tableau de bord Supabase → Authentication → Sign In / Providers → désactiver « Allow new users to
sign up ». Les comptes existants continuent de fonctionner. Attention : `supabase/config.jsonc`
contient `enable_signup: true` ; un `supabase config push` vers le projet les rouvrirait. Le
modifier aussi tant que l'incident dure.

### 4.3 Déconnecter un compte, ou le bloquer

Requêtes prêtes dans [`supabase/snippets/incident-confinement.sql`](../../supabase/snippets/incident-confinement.sql)
(SQL Editor du projet, ou `psql`), **à exécuter bloc par bloc, jamais en entier** :

- **déconnecter tous les appareils d'un compte** (bloc A) : suppression de ses sessions Supabase
  Auth. L'accès aux **données sensibles** s'arrête immédiatement : chaque lecture exige une session
  liée à un appareil actif (`private.current_session_is_active_device`), et l'appareil est détaché
  par la clé étrangère. Le jeton déjà émis reste valable 15 minutes au plus (`jwt_expiry`), pour les
  seules lectures de son propre profil et de ses propres clés publiques ;
- **bloquer le compte** (bloc B, avec le bloc A) : plus de nouvelle connexion ni de renouvellement.
  Équivaut au « Ban user » du tableau de bord (Authentication → Users). La levée (bloc C) est en
  commentaire, exprès ;
- **déconnecter tout le monde** (bloc D, en commentaire) : incident G1 sur l'authentification.
  Chaque utilisateur se reconnecte et obtient un **nouvel** appareil, non vérifié : il se vérifie
  seul si le navigateur détient encore les clés, sinon il faut la phrase de récupération ou une
  passkey (ADR 0008). Le bloc D n'arrête pas des jetons **forgés** avec un secret JWT volé : seule
  la rotation (§ 4.4) le fait.

Le titulaire d'un compte peut aussi agir lui-même depuis ses réglages (« Déconnecter tous les
appareils », révocation d'un appareil, retrait d'une passkey) : à lui conseiller en premier si
c'est son compte qui est pris.

### 4.4 Changer les secrets

Un secret exposé est **changé**, et l'ancien **révoqué** : jamais seulement retiré de l'endroit où il
a fui. Ordre conseillé pour un G1 : base, puis clés d'API et JWT, puis le reste. Après chaque
rotation, **vérifier que l'ancien secret est refusé** (par exemple, un appel à l'API avec l'ancienne
clé doit répondre 401).

| Secret                                                                             | Où il vit                                                                                                                                | Comment le changer                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Effet du changement                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mot de passe de la base                                                            | Supabase (projet)                                                                                                                        | tableau de bord → Project Settings → Database → réinitialiser le mot de passe                                                                                                                                                                                                                                                                                                                                                                                                       | les scripts qui s'y connectent (CLI, `bascule-paris.sh`) doivent recevoir le nouveau                                                                                                                                                                                                                                                                                                                                                                    |
| Clés d'API (`SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`) et signature des JWT | Supabase (projet) ; copie dans `/opt/lueur/runtime.conf` ; l'Edge Function `reveal-item` reçoit les siennes de Supabase                  | tableau de bord → Project Settings → API Keys / JWT Keys. **Selon le système du projet** : secret JWT historique → le changer (seul moyen d'invalider une clé `service_role` volée, qui en dérive) ; nouvelles clés (`sb_secret_…`, clés de signature) → créer une nouvelle clé, **révoquer** l'ancienne, et révoquer l'ancienne clé de signature si elle a fui. Puis mettre à jour `runtime.conf` et `bash infra/alpha/deploy.sh`                                                  | secret JWT historique : jetons en cours invalides (les sessions, elles, survivent : bloc D pour les fermer) ; site hors service entre le changement et le redéploiement                                                                                                                                                                                                                                                                                 |
| `LUEUR_SERVER_SECRET`                                                              | `/opt/lueur/runtime.conf`                                                                                                                | nouveau secret de 32 octets en base64 (`openssl rand -base64 32`), puis redéploiement                                                                                                                                                                                                                                                                                                                                                                                               | compteurs de tentatives remis à zéro ; empreintes d'IP du journal non rapprochables des anciennes ; cookies « appareil connu » à refaire ; **codes de secours MFA de tous les comptes invalides** : prévenir les comptes qui ont la MFA de les régénérer (un compte qui perd son application TOTP entre-temps est bloqué). **Ne pas le changer pendant une attaque par force brute** si le secret n'a pas fui : les verrouillages seraient remis à zéro |
| `LUEUR_NOTIFICATION_DISPATCH_SECRET` (routes internes)                             | `/opt/lueur/runtime.conf` **et** `/opt/lueur/internal-header` (lu par les unités systemd)                                                | nouvelle valeur en base64url sans bourrage (`openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`), écrite dans les **deux** fichiers (`Authorization: Bearer <valeur>` dans `internal-header`), puis redéploiement ; vérifier avec `journalctl -u 'lueur-internal@*'` (réponses 200)                                                                                                                                                                                              | aucun pour les utilisateurs si les deux fichiers sont à jour ; sinon notifications et maintenance échouent en silence                                                                                                                                                                                                                                                                                                                                   |
| `LUEUR_REVEAL_CALLER_SECRET` (appel de l'Edge Function de révélation, ADR 0052)    | `/opt/lueur/runtime.conf` **et** secrets de la fonction `reveal-item` (Supabase)                                                         | nouvelle valeur en base64url sans bourrage (`openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`) écrite dans `runtime.conf` (ou ligne supprimée puis `deploy.sh`, qui la régénère), redéploiement du site, puis la même valeur dans `supabase secrets set LUEUR_REVEAL_CALLER_SECRET` (par un fichier temporaire, jamais affichée : consigne de `deploy.sh`) ; vérifier qu'une photo s'ouvre et qu'un appel direct à la fonction sans en-tête ou avec l'ancien secret reçoit 403 | révélation refusée pour tous (403, photos qui ne s'ouvrent pas) entre les deux changements : les faire coup sur coup. Fuite seule : un tiers ayant aussi un jeton de compte pourrait obtenir des chemins signés réutilisables 60 s (limite N1) ; aucun fichier en clair exposé                                                                                                                                                                          |
| Identifiant et mot de passe SMTP                                                   | clé d'API IAM de l'application Scaleway « lueur-alpha-smtp » ; `/opt/lueur/runtime.conf` ; SMTP de Supabase Auth (Authentication → SMTP) | console Scaleway → IAM → Applications → clés d'API : nouvelle clé, mise à jour des deux endroits, puis **suppression de l'ancienne clé**                                                                                                                                                                                                                                                                                                                                            | emails suspendus entre les mises à jour                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Clés VAPID (`LUEUR_VAPID_*`)                                                       | `/opt/lueur/runtime.conf`                                                                                                                | nouvelle paire (commande du README), redéploiement                                                                                                                                                                                                                                                                                                                                                                                                                                  | les abonnements push existants ne reçoivent plus rien : chacun réactive les notifications de l'app                                                                                                                                                                                                                                                                                                                                                      |
| Clé SSH de l'instance                                                              | poste de Thibaut ; `authorized_keys` de l'instance                                                                                       | nouvelle paire, remplacer dans `authorized_keys`, retirer l'ancienne                                                                                                                                                                                                                                                                                                                                                                                                                | aucun                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Accès aux consoles (Supabase, Scaleway, GitHub)                                    | comptes de Thibaut, MFA activée                                                                                                          | changer le mot de passe, révoquer les sessions et jetons d'accès personnels, vérifier les membres et les clés                                                                                                                                                                                                                                                                                                                                                                       | aucun                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

**`supabase secrets set`** : la commande envoie aussi la valeur de développement de
`supabase/config.jsonc` si `LUEUR_REVEAL_CALLER_SECRET` n'est pas fournie. Pour changer un autre
secret de la fonction, fournir donc **aussi** celui-ci. Symptôme d'un oubli ou d'une rotation
incomplète : plus aucune photo ne s'ouvre, événement `reveal_caller_rejected` ou
`reveal_function_unavailable` dans les journaux du site.

Jamais de secret dans un ticket, un commit, une capture ou ce dépôt (règles 5 et 11 ; gitleaks
bloque la CI).

### 4.5 Conserver les preuves

Avant tout redéploiement (`deploy.sh` recrée le conteneur et efface ses journaux) et avant que la
rétention de Supabase ne les efface (courte, selon le plan) :

- exporter les journaux du conteneur (`docker logs lueur-alpha-web-1 > …`) et ceux de Supabase
  (tableau de bord → Logs : API, Auth, Storage, Edge Functions). Ce sont les seules traces des
  actions faites avec une clé `service_role`, qui n'écrit rien dans `audit.audit_log` ;
- les garder **hors du dépôt**, chiffrés, accès restreint à Thibaut : ils contiennent des adresses IP
  (règle 5). Les supprimer à la clôture du compte rendu, sauf procédure en cours.

## 5. Évaluer : que s'est-il passé, pour qui

Requêtes prêtes dans [`supabase/snippets/incident-evaluation.sql`](../../supabase/snippets/incident-evaluation.sql)
(lecture seule). Elles lisent le journal de sécurité (`audit.audit_log`, conservé un an), les
appareils, les compteurs de tentatives et les signaux de l'ADR 0040. Aucune ne renvoie d'email ni
d'IP en clair : le journal ne contient que des identifiants de compte et des empreintes d'IP (BLAKE2b
à clé), comparables entre elles tant que `LUEUR_SERVER_SECRET` n'a pas changé.

Questions à trancher, par écrit :

1. **Quoi** : quelles catégories de données ? Une fuite de la base expose, en plus des comptes et
   emails : pseudos, fuseaux horaires, contacts et invitations, dates et destinataires des
   calendriers, cases vues, adresses d'abonnement push, sauvegardes de clés chiffrées, et, côté
   Supabase Auth, adresses IP et navigateurs des sessions (`auth.sessions`,
   `auth.audit_log_entries`). Contenu en clair : non, **sauf clés exposées (§ 2.1)**.
2. **Qui** : quels comptes (identifiants) ? combien ? Pour un compte pris : quels contacts lui
   envoient des photos ?
3. **Quand** : début, découverte, fin.
4. **Comment** : faille, secret, compte pris, sous-traitant, instance ?
5. **Encore en cours ?** Si oui, retour au § 4.

### 5.1 Alerte « sortie de données » (catégorie `egress`, ADR 0051)

L'email donne deux volumes sur 24 h glissantes : le total livré à tous les comptes et le plus gros
volume livré à un seul compte, jamais lequel. Gravité G3 par défaut (aucun contenu exposé : les
fichiers livrés sont chiffrés et autorisés) ; le risque est l'**épuisement de la sortie du mois**,
qui coupe le service pour tous. Agir vite : les tranches de volume sont purgées après 25 heures.

À regarder, dans cet ordre :

1. **Quel compte** (identifiant seulement), dans le SQL Editor, tant que les tranches existent :

   ```sql
   select user_id, sum(byte_count) as bytes
   from private.download_volume_buckets
   where bucket_start >= private.download_volume_window_start()
   group by user_id
   order by bytes desc
   limit 5;
   ```

   Un compte au quota (1 Gio) est déjà refusé jusqu'à ce que ses tranches sortent de la fenêtre.
   Rapprocher l'identifiant de ses calendriers reçus : un destinataire de nombreux calendriers
   vidéo en décembre peut être légitime.

2. **Plusieurs comptes ensemble** (total élevé, aucun compte proche du quota) : chercher des comptes
   récents ou des empreintes d'IP communes dans le journal de sécurité (requêtes de
   `incident-evaluation.sql`) ; le quota par compte ne les bloque pas.
3. **Sortie réelle** : comparer, dans le tableau de bord Supabase (Usage → Egress), la sortie du
   jour au volume de l'email. Une sortie **bien supérieure** au volume autorisé signale
   des
   téléchargements hors du quota. La limite N1 (URL signée réutilisée par un appelant direct de
   `reveal-item`) est fermée depuis le 2026-12-22 (ADR 0052) : soupçonner une fuite de
   `LUEUR_REVEAL_CALLER_SECRET`, et chercher dans les journaux Storage de Supabase des
   téléchargements répétés du même objet (§ 4.5 : exporter d'abord ; ne jamais copier l'URL ni son
   jeton, règle 11).

Conduite : un compte abusif est déconnecté et bloqué (§ 4.3, blocs A et B) ; une fuite du secret d'appel justifie de le changer (§ 4.4) et, en attendant, de désactiver la
fonction `reveal-item` (§ 4.1,
« Couper le site ne coupe pas Supabase ») ; si la sortie du mois est presque épuisée sans abus,
c'est une question de capacité (`capacite.md`), pas un incident.

## 6. Notifier

### CNIL (article 33 du RGPD)

Toute violation de données personnelles est **notifiée sous 72 h** après sa découverte, **sauf** si
elle est « peu susceptible d'engendrer un risque » pour les personnes. Dans le doute, notifier :
une notification peut être complétée plus tard (notification initiale, puis complémentaire). Une
notification faite après 72 h est accompagnée des **motifs du retard**. Toute violation, notifiée ou
non, est inscrite au registre des violations (compte rendu du § 7, conservé hors du dépôt).

Éléments demandés : nature de la violation, catégories et nombre approximatif de personnes et
d'enregistrements, conséquences probables, mesures prises ou envisagées, contact (Thibaut).

### Personnes concernées (article 34)

À prévenir **sans tarder** si le risque pour elles est élevé (par exemple : emails exposés, compte
pris, clés exposées). L'article 34 prévoit une exception pour des données rendues incompréhensibles
par le chiffrement **si la clé n'est pas compromise** : elle couvre les photos, légendes et titres
d'une fuite de la base ou du stockage seuls, **jamais** les emails, les métadonnées, ni le contenu
dans les cas « clés exposées » (§ 2.1). Pour un compte pris avec remise de clés, prévenir aussi les
contacts qui lui envoient des photos.

Modèle (aucun contenu, aucun lien, comme tous les emails de Lueur, règle 10). Choisir **une** des
deux phrases entre crochets selon le § 2.1 :

> Objet : Lueur : information de sécurité concernant votre compte
>
> Bonjour,
>
> Le [date], nous avons découvert un incident de sécurité qui concerne votre compte Lueur :
> [description en une phrase, sans détail technique exploitable].
>
> [Clés non exposées : Vos photos, légendes et titres restent chiffrés de bout en bout : ils
> n'étaient pas lisibles par la personne à l'origine de l'incident.] [Clés exposées : La personne à
> l'origine de l'incident a pu lire les photos, légendes et titres [de votre compte / que vous avez
> envoyés à ce compte] entre le [date] et le [date].]
>
> Ce que nous avons fait : [mesures]. Ce que nous vous conseillons : ouvrez Lueur en tapant vous-même
> son adresse dans votre navigateur, changez votre mot de passe et vérifiez vos appareils connectés
> [et régénérez vos codes de secours] [et créez un nouveau compte pour obtenir de nouvelles clés].
>
> Pour toute question : [adresse de contact].
>
> L'équipe Lueur

## 7. Après l'incident : compte rendu

Dans les 7 jours, dans un document **hors du dépôt** (il contient des identifiants), ou dans l'avis
de sécurité GitHub (privé) s'il s'agit d'une faille :

```markdown
# Incident AAAA-MM-JJ : titre court

- Gravité : G1 | G2 | G3 ; clés exposées : oui | non
- Découverte : date et heure (UTC), par qui, comment
- Début et fin estimés :
- Données et personnes concernées : catégories, nombre
- Chronologie : heure, geste, auteur
- Cause :
- Preuves conservées : quoi, où, jusqu'à quand
- Notification CNIL : oui (date, numéro, motifs d'un retard éventuel) | non (pourquoi le risque est improbable)
- Information des personnes : oui (date, qui) | non (pourquoi)
- Corrections : PR, ADR, secrets changés (et anciens révoqués)
- Ce qui a bien marché, ce qui a manqué (sans recherche de coupable)
- Actions de suite : qui, quand
```

Puis : correction par PR (avec tests de non-régression, règle 14), mise à jour de cette page si un
geste a manqué ou était faux.

## 8. Exercice à blanc

Une fois par trimestre, et à chaque changement d'hébergement, en **local** (`pnpm dev`, jamais en
production), sauf l'étape 4 :

1. lancer les requêtes de `incident-evaluation.sql` sur la base locale et vérifier qu'elles
   répondent (pas de psql sur le poste : `docker exec -i supabase_db_lueur psql -U postgres -d
postgres -v account_id=… -v ip_hash=… -v since='…' < supabase/snippets/incident-evaluation.sql`) ;
2. créer un compte de test, le connecter, lui appliquer les blocs A puis B de
   `incident-confinement.sql` : vérifier que la page suivante redemande la connexion et que la
   connexion est refusée proprement, puis lever le blocage (bloc C décommenté pour l'occasion) ;
3. relire les tableaux des §§ 3 et 4.4 : contacts, emplacements des secrets, liens, système de clés
   du projet Supabase ;
4. sur l'instance, **sans rien arrêter** : `cd /opt/lueur && LUEUR_IMAGE_TAG=incident docker compose
config >/dev/null && echo ok` et `docker ps --filter name=lueur-alpha-web-1` ;
5. noter la date de l'exercice et les écarts ci-dessous.

| Date       | Où    | Résultat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-07 | local | `incident-evaluation.sql` : les 9 requêtes répondent (compte, empreinte d'IP et période réels de la base locale). `incident-confinement.sql` exécuté en entier par erreur (cas le pire) : seuls A et B s'appliquent (sessions du compte supprimées, compte bloqué 100 ans, sessions des autres comptes intactes) ; compte inconnu → exception, rien d'écrit ; bloc C décommenté → blocage levé. Non vérifiés : la redemande de connexion dans le navigateur (étape 2) et l'étape 4 sur l'instance, à faire au prochain exercice. |
