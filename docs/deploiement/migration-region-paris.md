# Déménager Supabase de Stockholm à Paris

Procédure pas à pas pour passer le projet Supabase « Lueur » de la région Stockholm (`eu-north-1`)
à Paris (`eu-west-3`). Gain attendu : chaque aller-retour entre le serveur (Paris) et la base passe
d'environ 60 ms à moins de 5 ms, soit environ 250 ms de moins par page.

> Supabase ne sait pas changer la région d'un projet existant ; la voie officielle est un **nouveau
> projet** ([Regions](https://supabase.com/docs/guides/platform/regions),
> [Migrating within Supabase](https://supabase.com/docs/guides/platform/migrating-within-supabase)).

**Faite le 2026-12-01** vers le projet « Lueur - Alpha » (`wdlxposdpptjzuewjnjf`, Paris), avec
`infra/alpha/bascule-paris.sh` :

- comptages identiques sur les 28 tables communes ;
- aucune référence orpheline ;
- 16 fichiers copiés et identiques ;
- site rebranché, en 200, minuteries actives.

Piège rencontré : `supabase db push` demande une confirmation dont la réponse par défaut est
« No ». Le contrôle « nouveau projet prêt » du script l'a vu avant toute coupure.

**Répétée en local le 2026-12-01**, avec une seconde pile Supabase jouant le projet de Paris.
Sur 388 comptes, 107 photos et 214 fichiers :

- comptages identiques sur les 29 tables contrôlées ;
- fichiers identiques octet pour octet ;
- 0 photo sans fichier conforme ;
- 0 référence orpheline sur les 32 clés étrangères ;
- sessions purgées, avec leurs dépendances en cascade ;
- connexion d'un compte copié et `/recus` en 200 sur la cible.

Relecture de sécurité : un constat bloquant (sessions et jetons copiés), corrigé par la purge des
sessions et l'exclusion des jetons (étapes 3 à 5).

## Ce qui est gardé, ce qui est perdu

| Gardé (copié)                                                                                                                                                                                                                                                               | Perdu ou à refaire                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Comptes, empreintes des mots de passe, facteurs MFA et codes de secours, pseudos, contacts, calendriers, photos (fichiers chiffrés et métadonnées), clés publiques, sauvegardes de clés, passkeys, abonnements push, journal d'audit, appareils (détachés de leur session). | **Sessions et jetons** : purgés exprès (étapes 3 et 5), chacun se reconnecte une fois. L'appareil se revérifie alors seul grâce aux clés du navigateur. **Liens d'email en cours** (réinitialisation, confirmation) : à redemander. Configuration Auth, fonction `reveal-item`, clés API : refaites (étapes 2 et 7). Journaux et statistiques du tableau de bord : restent dans l'ancien projet. |

Pourquoi purger les sessions : Supabase Auth garde les jetons de rafraîchissement en clair. Copiés,
ils resteraient valides à Paris et donneraient, à qui en détient un, une session d'**appareil
vérifié** sans nouvelle preuve des clés (section 7 bis des specs, ADR 0008). Le changement de nom du
cookie déconnecte le navigateur, mais n'invalide pas la session côté serveur.

Ne sont pas copiées non plus :

- les tables d'Auth que Lueur n'utilise pas (OAuth, SSO, SAML, SCIM, passkeys de Supabase). Leurs
  colonnes changent d'une version de Supabase Auth à l'autre, et la répétition a montré qu'elles
  pouvaient bloquer la restauration ;
- les jetons à usage unique et les états transitoires d'Auth (`one_time_tokens`, `flow_state`,
  `mfa_challenges`, `refresh_tokens`).

## Prérequis

- Docker en marche, CLI Supabase du dépôt (`pnpm exec supabase`), `ssh` vers l'instance.
- Une fenêtre d'environ **30 minutes** où le site est coupé.
- Le plan gratuit accepte deux projets actifs : l'ancien reste intact jusqu'à l'étape 9.
- Un dossier de travail **hors du dépôt**, par exemple `~/lueur-migration`.
  - Le fichier de données contient les empreintes de mots de passe et les secrets TOTP. Il ne quitte
    jamais ce poste, et il est effacé dans **tous** les cas : étape 8, ou retour arrière.
  - Avant de commencer, vérifie que le disque est chiffré (BitLocker actif : `manage-bde -status
C:`) et que ce dossier n'est ni synchronisé (OneDrive) ni indexé. Sur un SSD, l'effacement d'un
    fichier n'est pas garanti : seul le chiffrement du disque protège ce qui reste.
- Les chaînes de connexion passent en argument de `supabase db dump`, donc visibles dans la liste
  des processus pendant l'export. C'est un risque accepté sur un poste où tu es seul ; `psql` les
  reçoit, lui, par l'environnement du conteneur (`-e PGURL`, sans valeur dans la commande).

## 1. Créer le projet de Paris (Thibaut, la veille)

Tableau de bord Supabase, **New project** :

- nom « Lueur Paris » ;
- région **West EU (Paris)** ;
- mot de passe de base fort, gardé dans le gestionnaire de mots de passe.

Note la référence du projet (`NEW_REF`).

## 2. Préparer le nouveau projet (sans couper le site)

Depuis la racine du dépôt :

```sh
pnpm exec supabase link --project-ref <NEW_REF>
pnpm exec supabase db push
pnpm exec supabase functions deploy reveal-item
```

Depuis l'ADR 0052, le nouveau projet doit recevoir `LUEUR_REVEAL_CALLER_SECRET` (même valeur que
`runtime.conf`) **avant** le déploiement de la fonction : voir
[alpha.md, section 2](alpha.md#2-supabase-cloud).

Puis la configuration Auth, **exactement comme à la mise en ligne de l'alpha**
([alpha.md, section 2](alpha.md#2-supabase-cloud)) :

- `config diff` puis `config push` ;
- dans la console : Site URL `https://lueur.photo`, Redirect URLs, SMTP TEM, 30 emails par heure ;
- toute la liste de vérification, droits `auth.*` compris.

Une option à décider avant cette étape : activer des **clés de signature JWT asymétriques** sur le
nouveau projet (Settings, JWT). Les sessions sont de toute façon perdues, et `getClaims()`
vérifierait alors le jeton sur place, sans appeler Supabase Auth (ADR 0034).

## Version automatisée des étapes 3 à 8

`infra/alpha/bascule-paris.sh <NEW_REF>`, lancé depuis la racine du dépôt, enchaîne les étapes 3 à
8 :

- les secrets sont saisis sans écho au début ;
- tout est vérifié avant la coupure : connexions, nouveau projet vide ;
- chaque étape est contrôlée, et l'exécution s'arrête à la première erreur ;
- en cas d'échec avant la bascule, le site redémarre sur l'ancien projet ;
- le fichier de données est effacé dans tous les cas.

Les sections suivantes détaillent ce qu'il fait.

## 3. Couper le site, puis purger les sessions de l'ancien projet

Chaînes de connexion : tableau de bord, bouton **Connect**, _Session pooler_, de l'ancien et du
nouveau projet. Les mots de passe sont saisis sans écho, et jamais écrits dans un fichier ni dans
l'historique :

```sh
mkdir -p ~/lueur-migration
read -rs OLD_DB_URL   # colle la chaîne de l'ANCIEN projet (mot de passe compris), puis Entrée
read -rs NEW_DB_URL   # colle la chaîne du NOUVEAU projet, puis Entrée
export OLD_DB_URL NEW_DB_URL
```

Coupure du site, puis purge des sessions de l'ancien projet :

```sh
ssh -i ~/.ssh/scaleway_dev root@78.232.60.241 \
  'systemctl stop lueur-dispatch.timer lueur-maintenance.timer && docker compose -f /opt/lueur/compose.yaml stop'
PGURL="$OLD_DB_URL" docker run --rm -e PGURL postgres:17 \
  sh -c 'psql "$PGURL" -v ON_ERROR_STOP=1 -c "delete from auth.sessions"'
```

Pourquoi purger : un onglet resté ouvert, ou un appel direct à l'API, pourrait encore écrire
(rafraîchissement d'un jeton) pendant l'export. Sans session, plus rien n'écrit. La suppression
part en cascade vers les jetons, les preuves MFA, les défis et les réauthentifications ; les
appareils restent, détachés de leur session.

## 4. Exporter les données de l'ancien projet

Depuis la racine du dépôt :

```sh
EXCLUDED=""
for t in custom_oauth_providers oauth_authorizations oauth_client_states oauth_clients \
  oauth_consents saml_providers saml_relay_states scim_tokens scim_users sso_domains \
  sso_providers webauthn_challenges webauthn_credentials \
  refresh_tokens one_time_tokens flow_state mfa_challenges; do EXCLUDED="$EXCLUDED -x auth.$t"; done
pnpm exec supabase db dump --db-url "$OLD_DB_URL" --data-only --use-copy \
  -x storage.buckets -x storage.buckets_vectors -x storage.vector_indexes $EXCLUDED \
  -f ~/lueur-migration/data.sql
```

`storage.buckets` est exclu car le bucket `item-media` existe déjà : il est créé par les migrations
de l'étape 2.

## 5. Restaurer dans le nouveau projet

```sh
# Git Bash sous Windows : chemin converti pour Docker (MSYS_NO_PATHCONV, cygpath).
PGURL="$NEW_DB_URL" MSYS_NO_PATHCONV=1 docker run --rm -e PGURL \
  -v "$(cygpath -w ~/lueur-migration):/m" postgres:17 \
  sh -c 'psql "$PGURL" --single-transaction -v ON_ERROR_STOP=1 \
    -c "SET session_replication_role = replica" -f /m/data.sql'
```

- `session_replication_role = replica` désactive les triggers pendant la restauration. C'est la
  consigne de Supabase, et cela évite de rejouer l'audit et les contrôles d'écriture.
- `--single-transaction` garantit que tout passe, ou rien.
- Les triggers désactivés coupent aussi la vérification des clés étrangères : le contrôle des
  orphelins, plus bas, la refait.

Purge de contrôle des sessions sur le nouveau projet, dans une transaction normale, pour que les
cascades jouent. Il ne devrait y en avoir aucune, puisque l'ancien projet a été purgé à l'étape 3 :

```sh
PGURL="$NEW_DB_URL" docker run --rm -e PGURL postgres:17 \
  sh -c 'psql "$PGURL" -v ON_ERROR_STOP=1 -c "delete from auth.sessions"'
```

Comptages sur les deux projets. Les deux sorties doivent être **identiques**, sessions et jetons à
0 :

```sh
for side in ancien nouveau; do
  url=$([ "$side" = ancien ] && echo "$OLD_DB_URL" || echo "$NEW_DB_URL")
  PGURL="$url" docker run --rm -i -e PGURL postgres:17 sh -c 'psql "$PGURL" -tA -f -' \
    < supabase/snippets/migration-region-comptages.sql > ~/lueur-migration/comptages-$side.txt
done
diff ~/lueur-migration/comptages-ancien.txt ~/lueur-migration/comptages-nouveau.txt && echo IDENTIQUES
```

Si le nouveau projet a des tables que l'ancien n'avait pas (migrations plus récentes, par exemple
les passkeys), elles apparaissent seulement à droite, avec 0 ligne : c'est attendu. Le script
`infra/alpha/bascule-paris.sh` fait cette comparaison seul.

Références orphelines sur le nouveau projet : chaque ligne doit finir par `|0`.

```sh
PGURL="$NEW_DB_URL" docker run --rm -i -e PGURL postgres:17 sh -c 'psql "$PGURL" -tA -f -' \
  < supabase/snippets/migration-region-orphelins.sql | grep -v '|0$' || echo AUCUN_ORPHELIN
```

## 6. Copier les fichiers chiffrés

Clés `service_role` : Settings, API Keys, de chaque projet. Elles sont saisies sans écho, jamais
affichées ni écrites dans un fichier :

```sh
export LUEUR_SOURCE_SUPABASE_URL=https://cpowolxrornuarvladli.supabase.co
export LUEUR_TARGET_SUPABASE_URL=https://<NEW_REF>.supabase.co
read -rs LUEUR_SOURCE_SERVICE_ROLE_KEY && export LUEUR_SOURCE_SERVICE_ROLE_KEY
read -rs LUEUR_TARGET_SERVICE_ROLE_KEY && export LUEUR_TARGET_SERVICE_ROLE_KEY
node supabase/scripts/copy-storage.mjs copy
node supabase/scripts/copy-storage.mjs verify
```

`verify` doit finir par `0 absent(s) de la cible, 0 différent(s), 0 en trop`, avec un code de
sortie 0.

Enfin, sur le **nouveau** projet, cette requête doit renvoyer **0**. Elle compte les photos dont
le fichier n'a pas la taille enregistrée par la base :

```sh
PGURL="$NEW_DB_URL" docker run --rm -i -e PGURL postgres:17 sh -c 'psql "$PGURL" -tA -f -' \
  < supabase/snippets/migration-region-fichiers.sql
```

## 7. Rebrancher le site sur Paris

Sur l'instance, mets dans `/opt/lueur/runtime.conf` la nouvelle `SUPABASE_URL` et les nouvelles
clés `SUPABASE_ANON_KEY` et `SUPABASE_SERVICE_ROLE_KEY`. Utilise `set_conf.py` : les valeurs passent
par l'entrée standard et ne sont jamais affichées. Puis, depuis ton poste :

```sh
bash infra/alpha/deploy.sh
```

Le site et les deux minuteries redémarrent.

## 8. Vérifier, puis nettoyer

1. Connexion. Tout le monde se reconnecte une fois, et l'appareil se revérifie seul.
2. Ouvrir une photo reçue, en envoyer une, recevoir l'email « nouvel appareil ».
3. Une notification push le jour d'une ouverture.
4. Vérifications de l'alpha ([alpha.md, section 4](alpha.md#4-vérifications-avant-dinviter-ton-ami)).
5. Effacer les données de travail (à faire aussi en cas de retour arrière) :

   ```sh
   shred -u ~/lueur-migration/data.sql
   rm -r ~/lueur-migration
   unset OLD_DB_URL NEW_DB_URL LUEUR_SOURCE_SERVICE_ROLE_KEY LUEUR_TARGET_SERVICE_ROLE_KEY
   ```

## 9. Garder l'ancien projet quelques jours

**Dès que les vérifications de l'étape 8 sont passées**, mets l'ancien projet en pause, sans le
supprimer, pendant **7 jours**. C'est le filet de sécurité. Ses sessions sont déjà purgées
(étape 3).
Supprime-le ensuite (Thibaut, tableau de bord). Mets à jour la référence du projet dans la mémoire
du dépôt et dans [alpha.md](alpha.md).

## Retour arrière

- **Avant l'étape 7** : rien n'a changé pour l'ancien projet. Redémarre le site sur l'ancienne
  configuration :

  ```sh
  ssh … 'docker compose -f /opt/lueur/compose.yaml start && systemctl start lueur-dispatch.timer lueur-maintenance.timer'
  ```

  Tout le monde se reconnecte une fois, puisque les sessions ont été purgées à l'étape 3. Supprime
  ensuite le nouveau projet et recrée-le, ou vide-le, avant de réessayer. Efface `data.sql` comme à
  l'étape 8.

- **Après l'étape 7** : remettre l'ancienne configuration ferait perdre ce qui a été écrit à Paris
  entre-temps. Il faut refaire les étapes 3 à 6 dans l'autre sens, de Paris vers l'ancien projet,
  **après avoir vidé les données de l'ancien projet**. Sinon la restauration échoue sur des clés en
  double. Le plus simple est de restaurer dans un projet neuf.
