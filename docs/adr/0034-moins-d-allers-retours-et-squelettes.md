# 0034. Pages plus rapides : moins d'allers-retours vers Supabase, et squelettes de chargement

- Statut : accepté (demande de Thibaut du 2026-12-01 : « l'optim avec les points 2 et 3 (moins
  d'aller retour + skeleton) » ; détails décidés par Claude)
- Date : 2026-12-01

## Contexte

Une page de l'app mettait environ une seconde à s'afficher. La base Supabase est à Stockholm et le
serveur Next.js à Paris : chaque aller-retour coûte 50 à 80 ms. Or une page les enchaînait :

1. sa garde vérifiait la session, puis lisait l'état de la MFA (Supabase Auth, puis le registre),
   puis le pseudo, puis l'état des clés (en deux temps) ;
2. son cas d'usage revérifiait la session et relisait la MFA ;
3. il lisait enfin les données, souvent en deux temps.

Un toucher sur un onglet ne donnait en outre aucun retour visible tant que la page n'était pas prête.

Contraintes :

- Ne pas affaiblir les contrôles. Chaque page garde sa garde, et chaque cas d'usage sa propre
  vérification de session et de MFA.
- Rien ne doit être mémorisé entre deux requêtes, ni pendant une action qui change la session.

## Décision

### D1. Lectures partagées le temps d'un rendu de page

- `memoizeDuringRender(clé, lecture)` (`src/server/supabase/render-memo.ts`) partage une même
  promesse entre tous les appelants d'un rendu de page serveur, grâce à `cache()` de React.
- Y passent :
  - la session vérifiée et les facteurs TOTP (`renderScopedAuthProvider`) ;
  - les facteurs inconnus du registre MFA (`renderScopedMfaRegistry`) ;
  - le pseudo et l'état des clés, dans les gardes.
- Garde et cas d'usage font les mêmes vérifications qu'avant, mais ne paient la lecture qu'une
  fois.
- Hors d'un rendu, `cache()` ne mémorise rien : le code de React crée une table neuve quand aucune
  requête de rendu n'est active. Cela couvre les actions serveur, les routes et le proxy. Une
  action qui change la session (connexion, étape MFA, déconnexion) relit donc toujours l'état
  réel.
- Un rendu ne peut pas modifier la session, puisqu'un composant serveur ne pose pas de cookie.

### D2. Garde parallélisée

- `requireSignedInPage` lit l'état de la MFA et le pseudo en même temps.
- `requireReadyPage` (clés) lance l'état des clés dès que la session est vérifiée, en même temps
  que la MFA et le pseudo. Elle remplace la suite `requireSignedInPage` puis
  `requireVerifiedDevicePage` dans les pages de l'app.
- L'ordre des décisions ne change pas : connexion, étape MFA, pseudo, puis clés et appareil.

### D3. Données demandées pendant la garde

- Les pages lancent la lecture de leurs données avant la garde et ne l'attendent qu'après elle
  (`startEarly`). Si la garde redirige, rien de ce qui a été lu n'est affiché.
- Les cas d'usage revérifient la session et la MFA, et ne lisent qu'à travers la RLS avec le jeton
  de l'utilisateur. Seules des lectures sont lancées ainsi, jamais une écriture.
- Le rejet éventuel d'une lecture lancée tôt est suivi : jamais de « rejet non géré ».

### D4. Squelettes de chargement

- `loading.tsx` affiche aussitôt un squelette : une grille du mois pour les calendriers, une liste
  ailleurs. La barre de navigation reste en place et l'onglet touché s'allume tout de suite.
- Le scintillement est coupé si l'utilisateur a demandé de réduire les animations. Un seul message
  « Chargement… » est lu par les lecteurs d'écran.
- **Placement**, imposé par la sécurité : un squelette fait partir la page en 200 avant sa garde.
  - Aucun squelette au-dessus des pages qui répondent 404, c'est-à-dire un calendrier introuvable
    ou d'un autre compte (`[calendarId]`). Leurs 404 restent réels et identiques (protection IDOR,
    e2e `calendars.spec.ts` et `received.spec.ts`). Les pages en liste ont leur squelette dans un
    groupe de routes à part : `recus/(mois)` et `calendriers/(liste)`.
  - La mise en page `(app)` exige une session vérifiée, au-dessus des squelettes : un visiteur
    sans session reçoit un vrai 307 vers `/connexion`. La lecture est partagée avec la page,
    sans aller-retour de plus.
  - Pour une personne connectée, l'étape MFA, le pseudo manquant ou l'appareil non vérifié
    redirigent dans le flux (200, puis redirection) sur les pages à squelette. C'est accepté :
    aucune donnée n'est rendue avant la garde.

### D5. Relectures

- **Relecture de sécurité** : non bloquante. Elle a confirmé dans le code de Next 16 que les
  actions serveur ne s'exécutent jamais dans le contexte de rendu de React : `cache()` n'y
  mémorise rien. Points traités :
  - N1 : les squelettes cassaient les vrais 404 et 307, d'où le placement ci-dessus ;
  - N3 : une seule règle « clés et appareil » pour les deux gardes ;
  - N4 : ordre des redirections figé par des tests unitaires.
- **test-writer** :
  - tests unitaires de `memoizeDuringRender`, avec le build serveur de React, hors rendu et
    pendant un rendu simulé ;
  - tests unitaires de `startEarly` (aucun rejet non géré) et des lectures partagées ;
  - 21 tests de `requireReadyPage` (ordre des redirections, refus fermé, rejets suivis) ;
  - e2e des squelettes ;
  - les 3 e2e IDOR qui échouaient avec le premier placement des squelettes passent de nouveau.

## Mesure

Mesure faite en local, avec un relais qui ajoute 60 ms à chaque aller-retour entre le serveur et
Supabase (l'écart Paris-Stockholm) :

| Page                | Avant  | Après  |
| ------------------- | ------ | ------ |
| /recus              | 527 ms | 281 ms |
| /calendriers        | 561 ms | 294 ms |
| /contacts           | 537 ms | 283 ms |
| /espace             | 479 ms | 309 ms |
| /reglages/appareils | 534 ms | 258 ms |

Le nombre de requêtes ne change presque pas. C'est leur enchaînement qui est raccourci.

## Alternatives écartées

- **Une fonction SQL qui rend tout le contexte d'une page** (pseudo, MFA, clés) en un appel : gain
  proche de la parallélisation, mais une migration et une nouvelle surface `SECURITY DEFINER` en
  plus.
- **Un cache entre les requêtes** (session, MFA) : une révocation, ou un facteur ajouté par une
  session volée, ne serait plus vue tout de suite.
- **Retirer la garde ou la vérification du cas d'usage** : défense en profondeur perdue.

## Conséquences

- Les pages ne paient plus qu'environ trois ou quatre allers-retours au lieu de huit à dix.
- Deux pistes restent hors de cette décision :
  - **Clés de signature des JWT asymétriques** sur le projet Supabase de production. `getClaims()`
    vérifie alors le jeton sur place, sans appeler Supabase Auth : un ou deux allers-retours de
    moins par page. C'est un réglage du projet, à décider par Thibaut.
  - **Supabase en région Paris** : un aller-retour passerait d'environ 60 ms à moins de 5 ms. C'est
    une migration de projet, à décider par Thibaut.
