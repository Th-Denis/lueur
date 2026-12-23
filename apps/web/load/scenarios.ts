/**
 * Scénarios de charge k6 de Lueur (étape 8d-2, ADR 0044).
 *
 * Exécuté par k6 (image Docker épinglée, voir `e2e/load/load-test.load.ts`)
 * contre la copie de l'application démarrée par la CI : jamais contre la
 * production. Les données (sessions des destinataires, identifiants des
 * items, action de connexion capturée) viennent de `run/data.json`, écrit
 * par le harnais Playwright juste avant ; ce fichier n'est jamais versionné.
 *
 * Deux scénarios simultanés :
 * - `advent_morning` : chaque destinataire (un utilisateur virtuel par
 *   compte) ouvre, trois fois de suite, la liste de ses calendriers reçus, le
 *   calendrier, l'aperçu puis la photo de la case ouverte, et tente la case
 *   de demain (refus attendu : 404, comme pour un item inconnu) ;
 * - `sign_in_burst` : rafale de connexions refusées (compte inexistant)
 *   depuis des adresses toutes différentes, pour vérifier que l'action de
 *   connexion et ses limites tiennent sans erreur serveur.
 *
 * Critères bloquants (seuils k6, code de sortie non nul) : 100 % des
 * vérifications réussies et aucune réponse 5xx. Les durées (p95) sont
 * relevées dans le résumé, sans seuil bloquant (ADR 0044, D5).
 *
 * Données : aucune donnée réelle ; les cookies sont ceux de comptes jetables
 * de la pile locale et ne sont jamais écrits dans la sortie de k6.
 */
import { check, sleep } from 'k6';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import http, { type Params, type RefinedResponse } from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

/** Session d'un destinataire préparée par le harnais. */
interface RecipientSession {
  /** En-tête Cookie complet de la session (appareil vérifié). */
  readonly cookie: string;
  /** Adresse simulée (X-Forwarded-For), propre à ce destinataire. */
  readonly ip: string;
  /** Calendrier dont il est destinataire (un seul par destinataire). */
  readonly calendarId: string;
  /** Photo de 2020, ouverte pour tout fuseau. */
  readonly openItemId: string;
  /** Photo de 2099, fermée pour tout fuseau (« case de demain »). */
  readonly futureItemId: string;
}

/** Action de connexion capturée par le harnais, à rejouer telle quelle. */
interface CapturedAction {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Corps multipart d'origine, en base64. */
  readonly bodyBase64: string;
}

/** Contenu de `run/data.json`. */
interface LoadData {
  readonly baseUrl: string;
  readonly recipients: readonly RecipientSession[];
  readonly signIn: CapturedAction;
  /** Passages de chaque destinataire sur la case du jour (3). */
  readonly iterations: number;
  /** Connexions refusées par seconde pendant la rafale de 30 s (10). */
  readonly signInRate: number;
}

// Lu une fois par VU, dans le contexte d'initialisation (seul endroit où
// `open` est permis). Petit fichier : pas besoin de SharedArray.
const data = JSON.parse(open('./run/data.json')) as LoadData;

/** Corps de l'action de connexion, décodé une fois. */
const signInBody = encoding.b64decode(data.signIn.bodyBase64, 'std', 'b');

/** Durées par étape, en millisecondes (percentiles dans le résumé). */
const durations = {
  receivedList: new Trend('lueur_received_list', true),
  calendarPage: new Trend('lueur_calendar_page', true),
  revealThumbnail: new Trend('lueur_reveal_thumbnail', true),
  revealPhoto: new Trend('lueur_reveal_photo', true),
  revealTooEarly: new Trend('lueur_reveal_too_early', true),
  signIn: new Trend('lueur_sign_in', true),
};

/** Réponses 5xx, toutes étapes confondues : une seule fait échouer le test. */
const serverErrors = new Counter('lueur_server_errors');

/**
 * Options k6 : scénarios, seuils bloquants et statistiques du résumé.
 *
 * - `advent_morning` en `per-vu-iterations` : un VU par destinataire, tous
 *   lancés ensemble, chacun pour `iterations` passages ; `maxDuration`
 *   borne une passe bloquée sans fausser la mesure (3 passages tiennent en
 *   moins d'une minute sur la CI).
 * - `sign_in_burst` en `constant-arrival-rate` : le débit est imposé quelle
 *   que soit la durée des réponses, ce qui reproduit une rafale extérieure ;
 *   `maxVUs` laisse k6 ajouter des VU si le serveur ralentit.
 * - Seuils : un seul échec de vérification ou une seule 5xx font sortir k6
 *   avec le code 99, lu par le harnais.
 */
export const options = {
  // Les pages renvoient vers /connexion si la session tombe : on veut voir
  // la redirection (statut 3xx), pas la page de connexion.
  maxRedirects: 0,
  scenarios: {
    advent_morning: {
      executor: 'per-vu-iterations',
      exec: 'adventMorning',
      vus: data.recipients.length,
      iterations: data.iterations,
      maxDuration: '5m',
    },
    sign_in_burst: {
      executor: 'constant-arrival-rate',
      exec: 'signInBurst',
      rate: data.signInRate,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 20,
      maxVUs: 60,
    },
  },
  thresholds: {
    checks: ['rate==1'],
    lueur_server_errors: ['count==0'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

/**
 * Relève une réponse : durée, erreur serveur éventuelle et statut attendu.
 *
 * @param response - Réponse reçue.
 * @param trend - Série de durées de l'étape.
 * @param label - Nom de la vérification (sans donnée).
 * @param expected - Statut attendu.
 */
function record(response: RefinedResponse, trend: Trend, label: string, expected: number): void {
  trend.add(response.timings.duration);
  if (response.status >= 500) {
    serverErrors.add(1);
  }
  check(response, { [label]: (r) => r.status === expected });
}

/**
 * Paramètres d'une requête au nom d'un destinataire.
 *
 * Pourquoi `responseType: 'none'` : le corps est bien téléchargé (la charge
 * est réelle) mais pas gardé en mémoire par k6.
 *
 * @param recipient - Session du destinataire.
 * @param step - Étape (étiquette des métriques intégrées).
 * @returns Les paramètres.
 */
function asRecipient(recipient: RecipientSession, step: string): Params {
  return {
    headers: {
      Cookie: recipient.cookie,
      'X-Forwarded-For': recipient.ip,
      // Exigé par la route de révélation ; un navigateur le pose de lui-même.
      'Sec-Fetch-Site': 'same-origin',
    },
    responseType: 'none',
    tags: { step },
  };
}

/**
 * Matin de l'Avent : un destinataire ouvre la case du jour.
 *
 * Autant de VU que de destinataires ; tous démarrent ensemble, ce qui
 * reproduit le pic du matin. Pourquoi le numéro d'itération du scénario et
 * non `__VU` : les numéros de VU sont communs à tous les scénarios (ceux de
 * la rafale de connexions en prennent une partie). Les itérations du
 * scénario sont numérotées de 0 à (destinataires × passages − 1) : chaque
 * destinataire est servi autant de fois, une fois par vague.
 */
export function adventMorning(): void {
  const recipient = data.recipients[exec.scenario.iterationInTest % data.recipients.length];
  if (recipient === undefined) {
    throw new Error('Destinataire manquant pour ce VU.');
  }
  const base = data.baseUrl;
  record(
    http.get(`${base}/recus`, asRecipient(recipient, 'received_list')),
    durations.receivedList,
    'liste des calendriers reçus : 200',
    200,
  );
  record(
    // `/recus/{id}` ne fait que rediriger vers la vue unifiée : on demande
    // directement la page affichée.
    http.get(
      `${base}/recus?calendrier=${recipient.calendarId}`,
      asRecipient(recipient, 'calendar_page'),
    ),
    durations.calendarPage,
    'calendrier reçu : 200',
    200,
  );
  record(
    http.get(
      `${base}/api/item-reveal/${recipient.openItemId}/thumbnail`,
      asRecipient(recipient, 'reveal_thumbnail'),
    ),
    durations.revealThumbnail,
    'aperçu de la case ouverte : 200',
    200,
  );
  record(
    http.get(
      `${base}/api/item-reveal/${recipient.openItemId}/photo`,
      asRecipient(recipient, 'reveal_photo'),
    ),
    durations.revealPhoto,
    'photo de la case ouverte : 200',
    200,
  );
  record(
    http.get(
      `${base}/api/item-reveal/${recipient.futureItemId}/thumbnail`,
      asRecipient(recipient, 'reveal_too_early'),
    ),
    durations.revealTooEarly,
    'case de demain : 404 (jamais livrée avant sa date)',
    404,
  );
  // Temps de lecture entre deux passages, comme une vraie personne.
  sleep(1 + Math.random() * 2);
}

/**
 * Rafale de connexions refusées, chacune depuis une adresse différente.
 *
 * L'action capturée par le harnais (compte inexistant) est rejouée telle
 * quelle : même corps, mêmes en-têtes Next.js, seule l'adresse simulée
 * change.
 *
 * L'action serveur répond 200 même pour un refus (le message est dans le
 * flux de rendu) : le critère est l'absence d'erreur serveur.
 */
export function signInBurst(): void {
  // Adresse simulée, différente pour chaque connexion de la rafale, pour
  // que la limite par IP ne la regroupe pas. Uniquement des plages de
  // documentation (RFC 5737) : 192.0.2.0/24 puis 198.51.100.0/24, soit 508
  // adresses pour environ 300 connexions (203.0.113.0/24 sert aux
  // destinataires).
  const slot = exec.scenario.iterationInTest % 508;
  const ip = slot < 254 ? `192.0.2.${String(slot + 1)}` : `198.51.100.${String(slot - 253)}`;
  const response = http.post(data.signIn.url, signInBody, {
    headers: { ...data.signIn.headers, 'X-Forwarded-For': ip },
    responseType: 'none',
    tags: { step: 'sign_in' },
  });
  record(response, durations.signIn, 'connexion refusée sans erreur : 200', 200);
}

/**
 * Résumé de fin de test : écrit en JSON pour le harnais (critères, rapport),
 * avec une ligne courte sur la sortie standard.
 *
 * @param summary - Résumé agrégé fourni par k6.
 * @returns Fichiers à écrire.
 */
export function handleSummary(summary: unknown): Record<string, string> {
  return {
    '/load/report/summary.json': JSON.stringify(summary, null, 2),
    stdout: 'Résumé k6 écrit dans load/report/summary.json\n',
  };
}
