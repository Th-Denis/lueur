/**
 * Jetons de design de Lueur : piste A « Chaleureux et nostalgique » (specs,
 * section 10), choisie par Thibaut le 2026-11-30 (ADR 0014).
 *
 * Rôle : source unique des couleurs, polices, tailles, arrondis et jetons de
 * mouvement (durées et courbes, ADR 0042). Le web les
 * consomme par `theme.css` (thème Tailwind 4) ; le mobile les consommera par
 * NativeWind à l'étape 10. `theme.css` est vérifié contre ce fichier par
 * `tokens.test.ts` : une divergence fait échouer la CI.
 *
 * Deux niveaux :
 * - `palette` : les teintes de la piste A (cadeau fait main, album de
 *   famille), nommées d'après ce qu'elles évoquent ;
 * - `colors` : leur rôle dans l'interface (fond, texte, accent…). Les
 *   composants n'utilisent que les rôles : changer une teinte ne touche aucun
 *   composant.
 *
 * Accessibilité (WCAG 2.2 AA, public visé : familles et grands-parents) :
 * chaque couple texte / fond utilisé est vérifié à 4,5:1 au moins par
 * `tokens.test.ts` (liste `TEXT_PAIRS`, à compléter pour tout nouveau couple) ;
 * la taille de texte de base est de 18 px.
 */

/** Teintes de la piste A (valeurs hexadécimales, thème clair). */
export const palette = {
  /** Fond crème, papier ancien (specs : #F6EFE3). */
  cream: '#F6EFE3',
  /** Papier plus clair, pour les cartes et les champs. */
  paper: '#FBF7F0',
  /** Carton clair des cases encore fermées. */
  cardboard: '#E8DCC6',
  /** Kraft (specs : #C9A27E) : bordures et décors, jamais du texte. */
  kraft: '#C9A27E',
  /** Kraft foncé : texte secondaire. */
  kraftDark: '#76573A',
  /** Encre brune : texte principal. */
  ink: '#3B2A1E',
  /** Rouge sapin (specs : #9E2A2B) : actions principales, erreurs. */
  fir: '#9E2A2B',
  /** Rouge sapin foncé : survol des actions principales. */
  firDark: '#7E2021',
  /** Vert (specs : #2F5D50) : liens, focus, succès. */
  forest: '#2F5D50',
  /** Vert foncé : survol des liens. */
  forestDark: '#22463C',
  /** Bleu nuit : couleur de calendrier (ADR 0048). */
  nightBlue: '#2E4F7A',
  /** Prune : couleur de calendrier (ADR 0048). */
  plum: '#6A3D6B',
  /** Olive : couleur de calendrier (ADR 0048). */
  olive: '#4F6324',
  /** Moutarde : couleur de calendrier (ADR 0048). */
  mustard: '#7A5600',
} as const;

/** Rôles de couleur consommés par l'interface. */
export const colors = {
  /** Fond de page. */
  background: palette.cream,
  /** Fond des cartes, des champs et des cases ouvertes. */
  surface: palette.paper,
  /** Fond des cases fermées et des zones secondaires. */
  surfaceMuted: palette.cardboard,
  /** Texte principal. */
  text: palette.ink,
  /** Texte secondaire (aides, dates). */
  textMuted: palette.kraftDark,
  /** Bordures et séparateurs. */
  border: palette.kraft,
  /** Fond des actions principales. */
  accent: palette.fir,
  /** Survol des actions principales. */
  accentHover: palette.firDark,
  /** Texte sur fond `accent`. */
  onAccent: palette.paper,
  /** Liens. */
  link: palette.forest,
  /** Survol des liens. */
  linkHover: palette.forestDark,
  /** Contour de focus clavier. */
  focus: palette.forest,
  /** Messages d'erreur. */
  danger: palette.fir,
  /** Messages de réussite. */
  success: palette.forest,
  /**
   * Couleurs d'identité des calendriers reçus (ADR 0048), dans l'ordre
   * d'attribution. Elles ne reprennent AUCUNE teinte des autres rôles : les
   * couleurs de fonctionnement de l'app (rouge sapin « à voir » et actions,
   * vert des liens et réussites, bruns du texte) leur sont réservées, pour
   * qu'une marque de calendrier ne se confonde jamais avec un signal.
   */
  calendar1: palette.nightBlue,
  calendar2: palette.plum,
  calendar3: palette.olive,
  calendar4: palette.mustard,
} as const;

/**
 * Familles de polices. Les fichiers sont servis par le site lui-même
 * (paquets Fontsource) : aucune requête vers Google Fonts, rien qui échappe à
 * la CSP `font-src 'self'` ni ne renseigne un tiers sur les visiteurs.
 */
export const fonts = {
  /** Titres : Fraunces, serif ronde et chaleureuse. */
  display: "'Fraunces Variable', Georgia, serif",
  /** Texte : Nunito, sans empattement arrondie, très lisible. */
  body: "'Nunito Variable', system-ui, sans-serif",
  /** Chiffres à comparer (numéro de sécurité, codes). */
  mono: "ui-monospace, 'Cascadia Mono', Menlo, monospace",
} as const;

/**
 * Taille de texte de base : 18 px (1,125 rem). Pourquoi plus que les 16 px
 * habituels : le public visé comprend des grands-parents (specs, section 10,
 * « lisible pour les seniors »). Les tailles restent relatives : le zoom du
 * navigateur s'applique.
 *
 * Sur le web, cette valeur n'est pas dans `theme.css` : elle est appliquée par
 * `font-size: 112.5%` sur `:root` dans `apps/web/src/app/globals.css` (ce qui
 * agrandit aussi toutes les tailles en `rem`), et n'est donc pas couverte par
 * le test de cohérence avec `theme.css`. Les deux valeurs sont à changer
 * ensemble.
 */
export const baseFontSize = '1.125rem';

/** Arrondis : carton découpé, coins à peine adoucis. */
export const radii = {
  /** Petits éléments : champs, encadrés du numéro de sécurité. */
  sm: '0.25rem',
  /** Boutons et cartes. */
  md: '0.5rem',
} as const;

/**
 * Mouvement : durées (en millisecondes) et courbes des transitions de
 * l'interface (ADR 0042).
 *
 * Pourquoi des nombres : le code a parfois besoin d'attendre la fin d'une
 * animation CSS (pivot de la porte d'une case, `DOOR_OPENING_MS`) ; il lit la
 * même valeur que `theme.css` (`--duration-*`, vérifié par tokens.test.ts).
 * Pourquoi ces valeurs : une sortie plus brève que l'entrée (on quitte vite,
 * on accueille en douceur), et rien au-delà d'une demi-seconde, pour qu'un
 * enchaînement de photos reste vif sur un téléphone.
 */
export const motion = {
  /** Durées, en millisecondes (`--duration-fast`, `-base`, `-slow` en CSS). */
  durationsMs: {
    /** Sorties, fermetures, fondus du mouvement réduit. */
    fast: 160,
    /** Entrées et glissements d'une étape à l'autre. */
    base: 260,
    /** Pivot de la porte, transformation de la porte en Polaroid. */
    slow: 420,
  },
  /** Courbes (`--ease-out`, `--ease-in`, `--ease-in-out` en CSS). */
  easings: {
    /** Décélération : ce qui arrive. */
    out: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    /** Accélération : ce qui part. */
    in: 'cubic-bezier(0.4, 0, 1, 1)',
    /** Mouvement complet (pivot, respiration). */
    inOut: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
} as const;

/** Rôles de couleur, par nom. */
export type ColorRole = keyof typeof colors;
