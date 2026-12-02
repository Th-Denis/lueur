# 0033. Photo en plein écran avec zoom, et petit éditeur avant chiffrement

- Statut : accepté (demandes de Thibaut du 2026-12-01 ; détails décidés par Claude)
- Date : 2026-12-01

## Contexte

Thibaut a fait deux demandes :

- Le destinataire voit la photo dans un cadre Polaroid, à la taille de l'écran : il ne peut pas la
  regarder en grand ni zoomer sur un détail.
- L'expéditeur ne peut pas retoucher une photo avant de l'envoyer. L'éditeur de l'app Photos
  d'iPhone n'est pas accessible depuis le web. Retoucher dans Photos avant de choisir la photo
  marche, mais demande un détour.

Contraintes :

- Règle 1 : le serveur ne voit jamais une photo en clair. Toute retouche se fait donc sur
  l'appareil, avant le chiffrement.
- La CSP de production interdit les styles en ligne dans le HTML.
- Règle 9 : pas de dépendance sans justification.

## Décision

### D1. Plein écran avec zoom, sans bibliothèque

- Dans la visionneuse du jour, toucher la photo du Polaroid l'affiche seule, sur fond sombre
  (`PhotoZoom`, à l'intérieur de la `<dialog>` de la visionneuse).
- Gestes, par les « pointer events » du navigateur :
  - pincer (jusqu'à ×4) ;
  - toucher deux fois ou double-cliquer (×2,5 au point touché, ou retour à la photo entière) ;
  - déplacer la photo agrandie ;
  - molette ; boutons « Agrandir » et « Réduire » ; touches `+`, `-`, `0` ; flèches quand la photo
    est agrandie.
- Le balayage horizontal ne change de photo que si la photo est entière. Agrandie, le doigt la
  déplace.
- Le mode plein écran reste actif d'une photo à l'autre. Échap ne quitte que le plein écran, puis
  la visionneuse. Le focus revient sur la photo.
- Les calculs sont des fonctions pures testées (`zoom-math.ts`). La photo agrandie couvre toujours
  la zone et ne peut pas être « perdue » hors de l'écran.
- La photo affichée est l'URL `blob:` déjà déchiffrée : rien n'est retéléchargé.
- La transformation est posée en CSSOM (`element.style.transform`). Ce n'est pas un attribut
  `style` du HTML, donc la CSP l'accepte, et un mouvement de doigt ne provoque pas de rendu React.

### D2. Éditeur avant envoi : recadrer, pivoter, filtrer

- Après le choix des photos, et aussi pour un remplacement, une liste « Avant l'envoi » montre
  chaque photo avec sa vignette :
  - « Retoucher » ouvre l'éditeur ;
  - la corbeille retire la photo de la sélection ;
  - rien ne part avant « Envoyer ».
- L'éditeur (`PhotoEditor`) propose :
  - un recadrage au doigt ou au clavier, avec les proportions libre, carré, 3:4 et 4:3 ;
  - la rotation par quarts de tour ;
  - six filtres doux : Original, Chaud, Froid, Noir et blanc, Éclatant, Doux.
- Les retouches sont une description (`PhotoEdits` de `@lueur/core`, fonctions pures partageables
  avec le mobile). `preparePhoto` les applique au moment de l'envoi, avant le chiffrement, par le
  même code que l'aperçu (`renderEdited`). Ce que l'on voit est ce qui part.
- Les filtres sont des matrices de couleur appliquées aux pixels, et non
  `CanvasRenderingContext2D.filter`. Ce dernier manque sur des Safari encore répandus, et le
  résultat doit être identique partout.
- Le fichier d'origine n'est jamais modifié. Le ré-encodage JPEG retire toujours les métadonnées
  (EXIF), retouches ou non.
- Les contrôles de taille et de format réel (`decodeCheckedPhoto`) restent faits avant tout
  décodage, y compris pour l'aperçu et les vignettes.

### D3. Points issus des relectures

La relecture de sécurité est **non bloquante**. Points corrigés avant la PR :

- **N1** : `preparePhoto` revalide les retouches par `photoEditsSchema` (règle 13). Des valeurs
  hors bornes donnent un refus typé (`PhotoPreparationError`), jamais un canevas vide.
- **N4** : un échec de dessin (pas de contexte 2D, mémoire insuffisante) est capté par
  `drawEditedInto`. L'éditeur affiche le message « illisible » ; une vignette reste vide. La page
  ne tombe plus sur l'écran d'erreur.
- **N2 et N3** : tests ajoutés.
  - Unitaires : `packages/core/src/media/photo-edits.test.ts` (97 tests).
  - E2e : `apps/web/e2e/photo-editor.spec.ts`. Aucune requête autre que GET avant « Envoyer ».
    La photo déchiffrée par l'aperçu est carrée, grise et tournée comme demandé, sans segment
    EXIF. Le remplacement passe aussi par l'éditeur.
- **Bug trouvé par l'e2e** : fermer l'éditeur fermait aussi la fenêtre du jour, et la sélection
  « Avant l'envoi » était perdue. React fait remonter les événements `close` et `cancel` dans
  l'arbre des composants, et non dans celui du DOM, donc d'une `<dialog>` imbriquée à la
  `<dialog>` qui la contient. L'éditeur arrête leur propagation (`stopPropagation`).
- **Recadrage** : à la taille minimale, `dragCrop` agrandit les deux côtés ensemble, pour garder
  les proportions imposées.

Suivi, hors de cette PR :

- **N5** : chaque vignette « Avant l'envoi » décode le fichier entier, et jusqu'à 5 le font en
  parallèle. Pistes : décoder une fois par fichier, ou `createImageBitmap` avec redimensionnement.
  **Réglé le 2026-12-02** (`thumb-source-cache.ts`) :
  - chaque fichier n'est décodé qu'une fois, un seul à la fois ;
  - il est aussitôt réduit à 768 px, et l'image entière est libérée ;
  - les retouches redessinent la vignette depuis cette copie.

  `createImageBitmap` avec redimensionnement a été écarté : Safari ne gère pas ces options, et
  leur interaction avec l'orientation EXIF varie selon les navigateurs.

- **Sonde JIT de Zod 4** : sur `/calendriers`, Zod 4 essaie `Function("")` dans un `try` pour
  savoir s'il peut compiler ses schémas. La CSP le bloque, ce qui produit un rapport
  `script-src eval`, sans message dans la console. Le problème existait avant cette PR. Piste :
  `z.config({ jitless: true })`. L'e2e de l'éditeur ne relève les violations de CSP qu'après
  cette page.

## Alternatives écartées

- **Bibliothèque de zoom ou d'édition d'image** : règle 9. Les gestes et les calculs nécessaires
  tiennent dans peu de code pur et testé.
- **Retouche sur le serveur** : impossible, le serveur ne voit jamais la photo en clair
  (règle 1).
- **`CanvasRenderingContext2D.filter`** pour les filtres : absent de Safari encore répandus, et
  rendu différent d'un navigateur à l'autre (voir D2).
- **Transformation posée par un attribut `style` rendu par React** : refusé par la CSP de
  production, et un rendu React à chaque mouvement de doigt.
- **Renvoyer vers l'éditeur de l'app Photos** : pas accessible depuis le web, et un détour.

## Conséquences

- Un tap de plus à chaque envoi (« Envoyer la photo »), en échange de la possibilité de retoucher et
  de revoir la sélection. À revoir si l'usage montre que c'est gênant.
- Aucune dépendance ajoutée. Aucune modification de la crypto, de la base ni des politiques RLS.
- Limites :
  - pas de redressement fin de l'horizon, ni de réglages manuels (luminosité, contraste) ;
  - pas de retouche d'une photo déjà envoyée : il faut la remplacer ;
  - les gestes tactiles (pincement, balayage) sont testés par leurs calculs, pas en e2e.
