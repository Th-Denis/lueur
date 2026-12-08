# 0041. Emails mis en forme, gabarit commun

- Statut : accepté (maquette validée par Thibaut le 2026-12-07 ; décisions de détail prises par Claude
  dans le cadre de l'autonomie accordée)
- Date : 2026-12-07 ; D2 révisée le 2026-12-08 (logo), consignes du corps allégées le même jour

## Contexte

Lueur envoie trois familles d'emails :

- **les emails du serveur web** (`server/notifications/security-mailer.ts`) : 9 alertes de sécurité,
  l'invitation de contact (8b-1, ADR 0023) et la case ouverte du jour (7b-1, ADR 0020). Ils partaient
  déjà en texte et en HTML, mais le HTML n'était qu'une suite de `<p>` ;
- **l'alerte d'exploitation** (`ops-alert-mailer.ts`, ADR 0040), en texte seul, qui ne contient que des
  nombres ;
- **les emails de Supabase Auth** : quatre alertes natives (ADR 0010) dont les modèles
  (`supabase/templates/`) n'étaient eux aussi que des `<p>`, et quatre emails à lien (confirmation
  d'inscription, lien de connexion, réinitialisation du mot de passe, changement d'adresse) qui
  partaient avec les **modèles anglais par défaut** de Supabase.

Ces emails sont austères et sans lien visuel avec l'application (piste A, ADR 0014). Le public visé
(familles, grands-parents) doit pourtant reconnaître du premier coup d'œil un vrai email de Lueur.

Contraintes : aucun contenu ni aperçu (règle 10), aucune URL signée (règle 11), aucune énumération de
comptes (règle 12), aucune dépendance nouvelle, rien qui renseigne un tiers sur l'ouverture d'un email.

## Décision

### D1. Un gabarit commun, en HTML « email »

`server/notifications/email-layout.ts` transforme un contenu fixe (titre, aperçu, blocs : paragraphe,
note, encadré, bouton, frise décorative) en un HTML et un texte brut équivalents :

- mise en page en **tableaux et styles en ligne** (Gmail retire souvent `<style>`, Outlook pour Windows
  ignore flexbox) ; la balise `<style>` ne porte que des améliorations facultatives ;
- **couleurs importées de `@lueur/design-tokens`** (crème, papier, kraft, encre, rouge sapin) : changer
  un jeton change les emails ;
- polices : Georgia pour les titres (proche de Fraunces), police du système pour le texte ; Fraunces et
  Nunito demanderaient un chargement distant ;
- **mode sombre** : `color-scheme: light dark` et une media query `prefers-color-scheme` (Apple Mail,
  iOS Mail, Outlook macOS) appliquent une déclinaison sombre propre aux emails, dont les contrastes
  (4,5:1 au moins) sont testés. Gmail et Outlook.com inversent eux-mêmes les couleurs ; les teintes
  claires choisies y restent lisibles ;
- un pied de page commun rappelle que Lueur ne demande jamais de mot de passe ni de phrase de
  récupération par email (aide à repérer un hameçonnage).

### D2. Aucune ressource distante ; logo joint au message (révisée le 2026-12-08)

Pas d'image distante ni de pixel de suivi : rien n'est chargé à l'ouverture, donc personne (ni nous, ni
un tiers) n'apprend qu'un email a été lu. La frise de cases de l'email « case ouverte » est un décor
fixe, sans aucune donnée.

Logo :

- **emails du serveur web** : l'icône du site (PNG 192 px, 2,6 Ko, `email-logo.ts`) est jointe au
  message en pièce intégrée (`Content-ID`, `cid:`), dans une partie `multipart/related`. Elle voyage
  dans l'email : rien n'est chargé à l'ouverture, et les messageries l'affichent sans demander
  d'autoriser les images. La seule source d'image acceptée est ce `cid:` (tests) ;
- **modèles de Supabase Auth** : Supabase Auth ne peut pas joindre de fichier ; une image distante
  trahirait l'ouverture. Ces emails affichent le seul nom « Lueur », en Georgia.

Pourquoi la révision : la première version dessinait le logo avec deux cellules de tableau colorées.
Thibaut a constaté le 2026-12-08 qu'il s'affichait mal dans les messageries ; une image jointe est le
seul moyen fiable d'afficher l'icône sans rien charger à l'ouverture.

Consignes du corps (même date) : la phrase « ouvrez Lueur en tapant vous-même son adresse dans votre
navigateur », répétée dans le corps de plusieurs emails, les rendait peu naturels. Elle est retirée. Le
conseil anti-hameçonnage tient dans le pied de page commun (« nos alertes de sécurité ne contiennent
jamais de lien, et nous ne vous demanderons jamais votre mot de passe ni votre phrase de récupération »), et les emails du site n'ont toujours aucun lien
à suivre (D3).

### D3. Liens : seulement ceux de Supabase Auth, par construction

Le seul bloc qui porte un lien est le bouton, dont la cible a le type littéral `'{{ .ConfirmationURL }}'`
: le serveur web ne peut pas mettre un lien dans ses propres emails, ni une URL calculée (encore moins
une URL signée). Les alertes de sécurité restent sans lien (un email de sécurité sans lien ne peut pas
servir de modèle d'hameçonnage crédible). Sous le bouton, le lien est répété en clair pour les
messageries qui n'affichent pas le bouton.

### D4. Modèles de Supabase Auth générés depuis le même gabarit

`server/notifications/auth-email-templates.ts` décrit les huit modèles de Supabase Auth (quatre alertes,
quatre emails à lien, en français). Les fichiers `supabase/templates/*.html` en sont des **instantanés
de fichier** de Vitest (`toMatchFileSnapshot`) : la CI échoue si un fichier est modifié à la main ou n'a
pas été régénéré (`pnpm --filter @lueur/web test -- -u auth-email-templates`), et le test vérifie que
les sujets de `supabase/config.jsonc` sont identiques. Le dossier est exclu de Prettier, qui le
reformaterait.

Les modèles à lien n'utilisent que `{{ .ConfirmationURL }}` : ni `{{ .Email }}`, ni `{{ .NewEmail }}`,
ni `{{ .Token }}`. Ils ne donnent pas de durée de validité, qui dépend de la configuration de
production (« à usage unique et expire rapidement »). `invite` et `reauthentication` ne sont pas
utilisés par Lueur et gardent le modèle par défaut.

### D5. Texte brut conservé ; alerte d'exploitation inchangée

Les emails du serveur web partent en `multipart/alternative` (texte + HTML, mêmes phrases ; le texte
brut se termine par le séparateur de signature `-- ` et le pied de page). Supabase Auth n'envoie que la
partie HTML : ses modèles restent lisibles sans styles.

L'alerte d'exploitation reste en texte seul : elle ne s'adresse qu'à l'équipe, ne contient que des
nombres (ADR 0040, D4), et le texte seul ne peut rien injecter.

## Alternatives écartées

- **Logo en image distante** : elle renseigne sur l'ouverture et est bloquée par défaut.
- **Logo dessiné en cellules de tableau** (première version de D2) : mal affiché dans plusieurs
  messageries. La pièce jointe intégrée (2,6 Ko) peut apparaître comme trombone dans quelques
  messageries ; c'est accepté contre une icône fiable.
- **Bibliothèque de gabarits (MJML, React Email)** : nouvelle dépendance et étape de compilation pour
  une dizaine d'emails fixes ; le gabarit tient en un seul module testé, de quelques centaines de
  lignes commentaires compris.
- **Modèles Supabase écrits à la main** : deux sources de vérité, divergence assurée avec les emails
  du site.
- **Mode sombre complet pour Gmail / Outlook.com** : ces clients ignorent `prefers-color-scheme` et
  imposent leur propre inversion ; les contourner demande des astuces fragiles.

## Conséquences

- Tous les emails se ressemblent et reprennent l'identité de l'application ; les textes existants sont
  inchangés, seuls s'ajoutent un titre, un aperçu fixe, l'encadré « Ce n'est pas vous ? » et le pied de
  page.
- Les tests de contenu (aucun chiffre, aucune adresse…) portent désormais sur le **texte visible** du
  HTML, le CSS du gabarit contenant des tailles en pixels et `@media` ; la structure brute est vérifiée
  à part (aucun lien, aucune image, aucune ressource distante).
- **Mise en production** : les quatre nouveaux modèles et sujets doivent être reportés par Thibaut dans
  la copie ajustée de la configuration Auth de production, jamais par `supabase config push` depuis le
  dépôt brut. La pile locale doit être redémarrée pour relire les modèles.
- **Production** : aucun contrôle automatique ne compare les modèles de Supabase Cloud aux fichiers
  du dépôt (relecture de sécurité, N5) ; la procédure de mise en ligne
  (`docs/deploiement/alpha.md`, § 2) impose de les copier et de vérifier un email reçu. À reprendre
  pour l'auto-hébergement sur Scaleway.
- `{{ .ConfirmationURL }}` est inséré sans échappement par le gabarit : c'est Supabase Auth qui
  construit cette URL (`redirect_to` encodé et filtré par la liste autorisée) et l'échappe s'il lit
  les modèles avec `html/template`. À vérifier lors du passage à Supabase Auth auto-hébergé
  (relecture de sécurité, N4).
- Si Supabase Auth interprète les modèles avec `html/template` de Go, les commentaires HTML (dont les
  commentaires conditionnels pour Outlook pour Windows) sont retirés : la carte y occupe alors toute la
  largeur, sans autre effet.
