/**
 * Tests de charge de Lueur (étape 8d-2, ADR 0044).
 *
 * Rôle : harnais Playwright qui
 * 1. crée par le vrai parcours une expéditrice, un destinataire modèle et
 *    4 calendriers, chacun avec deux photos (2020 : ouverte ; 2099 : fermée,
 *    pour tout fuseau) et le modèle pour destinataire ;
 * 2. fabrique les autres destinataires par copie du modèle (`load-data.ts`),
 *    répartis à tour de rôle sur les calendriers (au plus 30 chacun), et
 *    vérifie que chacun obtient bien l'aperçu de sa case ouverte ;
 * 3. capture, sans l'envoyer, une action de connexion refusée (compte
 *    inexistant), rejouée en rafale par k6 ;
 * 4. lance k6 (image officielle épinglée) sur `load/scenarios.ts`, pendant
 *    que l'expéditrice envoie deux photos par l'interface dans le premier
 *    calendrier ;
 * 5. vérifie les critères : seuils k6 tenus (aucune 5xx, toutes les
 *    vérifications réussies), dans chaque calendrier photo de demain jamais
 *    livrée ni gelée et un seul événement de première livraison pour la
 *    photo ouverte, envois de l'expéditrice aboutis ;
 * 6. écrit le rapport `load/report/report.md` (artefact de la CI), avant
 *    les assertions pour qu'il reste disponible en cas d'échec.
 *
 * Lancement : `pnpm --filter @lueur/web test:load`, pile Supabase locale
 * démarrée ; Linux seulement (`docker run --network host`). La variable
 * `LUEUR_LOAD_RECIPIENTS` réduit le nombre de destinataires pour un essai
 * local (5 au moins, voir `RECIPIENTS`).
 *
 * Cible : la copie de l'application démarrée par la configuration Playwright
 * (build de production, pile Supabase locale), jamais la production.
 *
 * Données : comptes jetables de la pile locale. Les cookies de session ne
 * passent à k6 que par `load/run/data.json` (monté dans le conteneur, effacé
 * après le test), jamais par la ligne de commande ni les journaux.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CALENDAR_MAX_RECIPIENTS } from '@lueur/core';
import { expect, test, type Request } from '@playwright/test';

import { openOtherDevice, readAccessToken, sessionIdentity } from '../support/auth-flows';
import {
  addPhotosToDay,
  closeDay,
  dayPhotoRow,
  SENT,
  sendPhotoForDay,
  shownDay,
} from '../support/day-editor';
import { newTestEmail } from '../support/local-stack';
import { captureAction } from '../support/passkey-flows';
import {
  addRecipient,
  becomeContacts,
  createCalendar,
  createVerifiedAccount,
  makeJpegWithExif,
  sqlRows,
  sqlUuid,
} from '../support/photo-flows';
import { cloneRecipients } from './load-data';

/**
 * Image officielle de k6 (2.4.0, publiée le 2026-11-12), épinglée par
 * l'empreinte de son index multi-plateforme (règle 9, ADR 0044, D2).
 * Dependabot ne suit pas cette empreinte : elle est révisée à la main avec
 * celle de ZAP, à chaque revue de sécurité, en reprenant une version stable
 * publiée depuis au moins 7 jours.
 */
const K6_IMAGE =
  'grafana/k6@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';

/** Dossier des scénarios, monté en `/load` dans le conteneur. */
const LOAD_DIR = fileURLToPath(new URL('../../load', import.meta.url));

/** Données de la passe (cookies compris), jamais versionnées. */
const RUN_DIR = path.join(LOAD_DIR, 'run');

/** Résumé k6 et rapport (artefact de la CI). */
const REPORT_DIR = path.join(LOAD_DIR, 'report');

/**
 * Nombre de destinataires simultanés (ADR 0044, D4) : environ cinq fois ce
 * qu'une bêta entre amis devrait connaître. Réglable pour un essai local
 * par `LUEUR_LOAD_RECIPIENTS`, avec au moins `CALENDARS + 1` destinataires :
 * le modèle joue le premier calendrier et les copies sont réparties à tour
 * de rôle à partir du premier ; en dessous, un calendrier n'est ouvert par
 * personne et le contrôle du gel (un seul événement de première livraison)
 * échoue.
 */
const RECIPIENTS = Number(process.env['LUEUR_LOAD_RECIPIENTS'] ?? '100');

/**
 * Calendriers de l'expéditrice. Un calendrier compte au plus
 * `CALENDAR_MAX_RECIPIENTS` (30) destinataires : 100 destinataires se
 * répartissent en 4 calendriers d'environ 25 (26, 26, 26 et 25 en comptant
 * le modèle, destinataire des quatre), comme plusieurs familles un matin de
 * l'Avent.
 */
const CALENDARS = 4;

/** Calendrier préparé : ses deux photos. */
interface CalendarUnderLoad {
  readonly calendarId: string;
  readonly openItemId: string;
  readonly futureItemId: string;
}

/** Passages de chaque destinataire sur la case du jour. */
const ITERATIONS = 3;

/** Connexions refusées par seconde pendant la rafale (30 s). */
const SIGN_IN_RATE = 10;

/**
 * Délai accordé à un envoi de l'expéditrice pendant le pic. Plus large que
 * celui des e2e (30 s) : la mesure de cette durée sous charge fait partie
 * du rapport ; au-delà, l'envoi est jugé en échec.
 */
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * Envoie une photo par l'édition de son jour et attend « prête ».
 *
 * La durée mesurée va du dépôt du fichier dans l'interface à l'affichage du
 * statut « prête » : préparation, chiffrement, enveloppement pour chaque
 * destinataire et dépôt compris, comme pour une vraie personne.
 *
 * @param page - Page du calendrier de l'expéditrice.
 * @param hue - Teinte de l'image de test.
 * @param when - Date et heure `AAAA-MM-JJTHH:MM`.
 * @returns La durée de l'envoi, en millisecondes.
 * @throws Échec d'assertion Playwright si l'envoi n'est pas « prêt » sous
 *   `UPLOAD_TIMEOUT_MS`.
 */
async function timedUpload(
  page: Parameters<typeof makeJpegWithExif>[0],
  hue: number,
  when: string,
): Promise<number> {
  const buffer = await makeJpegWithExif(page, hue);
  const started = Date.now();
  await addPhotosToDay(page, when, [
    { name: `charge-${String(hue)}.jpg`, mimeType: 'image/jpeg', buffer },
  ]);
  const shown = `${shownDay(when.slice(0, 10))} à ${when.slice(11, 16)}`;
  await expect(dayPhotoRow(page, shown).locator('.contact-list__status').first()).toHaveText(SENT, {
    timeout: UPLOAD_TIMEOUT_MS,
  });
  const elapsed = Date.now() - started;
  await closeDay(page);
  return elapsed;
}

/** Statistiques de durée relevées par k6 pour une étape. */
interface TrendValues {
  readonly avg: number;
  readonly med: number;
  readonly 'p(90)': number;
  readonly 'p(95)': number;
  readonly 'p(99)': number;
  readonly max: number;
}

/** Résumé écrit par `handleSummary` (seuls les champs lus ici). */
interface K6Summary {
  readonly metrics: Readonly<
    Record<
      string,
      {
        readonly values: Readonly<Record<string, number>>;
        readonly thresholds?: Readonly<Record<string, { readonly ok: boolean }>>;
      }
    >
  >;
}

/** Étapes relevées, dans l'ordre du rapport. */
const STEPS: readonly { readonly metric: string; readonly label: string }[] = [
  { metric: 'lueur_received_list', label: 'Liste des calendriers reçus (page)' },
  { metric: 'lueur_calendar_page', label: 'Calendrier reçu (page)' },
  { metric: 'lueur_reveal_thumbnail', label: 'Révélation : aperçu' },
  { metric: 'lueur_reveal_photo', label: 'Révélation : photo' },
  { metric: 'lueur_reveal_too_early', label: 'Case de demain (refus 404)' },
  { metric: 'lueur_sign_in', label: 'Connexion refusée (rafale)' },
];

/**
 * Lance k6 dans son conteneur et attend la fin.
 *
 * Pourquoi `--network host` : k6 doit joindre l'application sur
 * 127.0.0.1:3100 (même raison que pour ZAP, ADR 0043). `K6_NO_USAGE_REPORT`
 * : aucune donnée d'usage envoyée à Grafana Labs.
 *
 * L'origine de l'application et les sessions sont dans `run/data.json`.
 *
 * @returns Le code de sortie de k6 (99 : seuil franchi).
 */
function runK6(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'host',
        // Durcissement : scénarios et données en lecture seule, seul le
        // dossier du rapport est inscriptible ; aucun privilège noyau.
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '-v',
        `${LOAD_DIR}:/load:ro`,
        '-v',
        `${REPORT_DIR}:/load/report:rw`,
        '-e',
        'K6_NO_USAGE_REPORT=true',
        '-w',
        '/load',
        K6_IMAGE,
        'run',
        '--quiet',
        '/load/scenarios.ts',
      ],
      { stdio: 'inherit' },
    );
    child.on('error', reject);
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
}

/**
 * Capture l'action de connexion d'un compte inexistant, sans l'envoyer.
 *
 * Pourquoi ne garder que ces en-têtes : ce sont ceux dont Next.js a besoin
 * pour router l'action serveur (`next-action`, arbre du routeur) et pour son
 * contrôle d'origine (`origin`) ; les autres (cookies du visiteur, empreinte
 * du navigateur) n'ont rien à faire dans `run/data.json`.
 *
 * @param request - Requête capturée.
 * @returns L'adresse, les en-têtes utiles (origine comprise) et le corps.
 */
async function describeAction(
  request: Request,
): Promise<{ url: string; headers: Record<string, string>; bodyBase64: string }> {
  const headers = Object.fromEntries(
    Object.entries(await request.allHeaders()).filter(([name]) =>
      ['next-action', 'next-router-state-tree', 'content-type', 'accept', 'origin'].includes(
        name.toLowerCase(),
      ),
    ),
  );
  expect(headers['next-action']).toBeTruthy();
  const body = request.postDataBuffer();
  expect(body).not.toBeNull();
  return { url: request.url(), headers, bodyBase64: (body ?? Buffer.alloc(0)).toString('base64') };
}

/**
 * Ligne du rapport pour une étape (durées en millisecondes).
 *
 * @param label - Étape.
 * @param values - Statistiques k6, absentes si l'étape n'a pas tourné.
 * @returns La ligne Markdown.
 */
function reportRow(label: string, values: TrendValues | undefined): string {
  if (values === undefined) {
    return `| ${label} | — | — | — | — |`;
  }
  const ms = (value: number): string => String(Math.round(value));
  return `| ${label} | ${ms(values.med)} | ${ms(values['p(95)'])} | ${ms(values['p(99)'])} | ${ms(values.max)} |`;
}

test('pic du matin de l’Avent et rafale de connexions, sans erreur serveur', async ({
  page,
  browser,
  baseURL,
}) => {
  // Deux comptes réels (Argon2id), dix envois, copies, k6 : délai large.
  test.setTimeout(25 * 60_000);
  const target = baseURL ?? '';
  expect(target).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

  // Arrange 1 : expéditrice, destinataire modèle, contact.
  const sender = await createVerifiedAccount(page, 'charge-a');
  const templateDevice = await openOtherDevice(browser, baseURL);
  const templatePseudo = await createVerifiedAccount(templateDevice.page, 'charge-b');
  await becomeContacts(templateDevice.page, page, sender, templatePseudo);
  const senderId = sessionIdentity(await readAccessToken(page.context())).userId;
  const templateId = sessionIdentity(await readAccessToken(templateDevice.context)).userId;

  // Arrange 2 : CALENDARS calendriers, chacun avec une photo ouverte (2020)
  // et une photo fermée (2099) pour tout fuseau, envoyées avant tout
  // destinataire, puis le modèle comme destinataire.
  const calendars: CalendarUnderLoad[] = [];
  for (let index = 0; index < CALENDARS; index += 1) {
    const calendarId = await createCalendar(page, `Calendrier de charge ${String(index + 1)}`);
    await sendPhotoForDay(page, 40 + index * 20, '2020-12-01T00:00');
    await sendPhotoForDay(page, 200 + index * 20, '2099-12-02T08:00');
    await closeDay(page);
    const [openItemId = '', futureItemId = ''] = sqlRows(
      `select id from public.items where calendar_id = '${sqlUuid(calendarId)}'
         order by reveal_local, id;`,
    ).map(sqlUuid);
    await addRecipient(page, templatePseudo);
    await expect
      .poll(
        () =>
          sqlRows(
            `select count(*) from public.item_keys
              where recipient_id = '${sqlUuid(templateId)}'
                and item_id in ('${openItemId}', '${futureItemId}');`,
          ),
        { timeout: 20_000 },
      )
      .toEqual(['2']);
    calendars.push({ calendarId, openItemId, futureItemId });
  }

  // Arrange 3 : copies du modèle (RECIPIENTS au total, modèle compris),
  // réparties à tour de rôle sur les calendriers. Le modèle est destinataire
  // de tous les calendriers ; dans k6, il joue le n° 0 (premier calendrier).
  const clones = await cloneRecipients({
    templateId,
    senderId,
    calendarIds: calendars.map((calendar) => calendar.calendarId),
    count: RECIPIENTS - 1,
  });
  const templateCookie = (await templateDevice.context.cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
  const recipients = [
    { cookie: templateCookie, calendarIndex: 0 },
    ...clones.map((clone) => ({ cookie: clone.cookie, calendarIndex: clone.calendarIndex })),
  ].map(({ cookie, calendarIndex }, index) => {
    const calendar = calendars[calendarIndex];
    if (calendar === undefined) {
      throw new Error('Calendrier inconnu.');
    }
    return {
      cookie,
      // Adresses de documentation (RFC 5737) : une par destinataire, pour
      // que les limites par IP s'appliquent comme pour de vraies personnes.
      ip: `203.0.113.${String((index % 250) + 1)}`,
      ...calendar,
    };
  });
  expect(recipients).toHaveLength(RECIPIENTS);
  for (const calendar of calendars) {
    const count = recipients.filter((r) => r.calendarId === calendar.calendarId).length;
    expect(count, 'destinataires par calendrier').toBeLessThanOrEqual(CALENDAR_MAX_RECIPIENTS);
  }

  // Contrôle des copies : chacune obtient l'aperçu de sa case ouverte. Une
  // copie mal faite échouerait ici, avant la charge, avec un message clair.
  for (const [index, recipient] of recipients.entries()) {
    const response = await fetch(`${target}/api/item-reveal/${recipient.openItemId}/thumbnail`, {
      headers: {
        Cookie: recipient.cookie,
        'X-Forwarded-For': recipient.ip,
        'Sec-Fetch-Site': 'same-origin',
      },
      redirect: 'manual',
    });
    await response.arrayBuffer();
    expect(response.status, `destinataire n° ${String(index)} : aperçu`).toBe(200);
  }

  // Arrange 4 : action de connexion d'un compte inexistant, capturée.
  const visitor = await openOtherDevice(browser, baseURL);
  await visitor.page.goto('/connexion');
  const signInRequest = await captureAction(
    visitor.page,
    '/connexion',
    () => true,
    async () => {
      await visitor.page.getByLabel('Adresse email').fill(newTestEmail('charge-inconnu'));
      await visitor.page.getByLabel('Mot de passe').fill('pas le bon mot de passe 2026');
      await visitor.page.getByRole('button', { name: 'Se connecter' }).click();
    },
  );
  const signIn = await describeAction(signInRequest);
  await visitor.context.close();

  // Envois pendant le pic : premier calendrier, page rechargée après les
  // copies (sinon le serveur refuserait l'envoi, « le calendrier a changé
  // entre-temps », comme pour une vraie personne).
  const [uploadCalendar] = calendars;
  if (uploadCalendar === undefined) {
    throw new Error('Aucun calendrier.');
  }
  await page.goto(`/calendriers/${uploadCalendar.calendarId}`);

  // Données de la passe, lisibles par l'utilisateur du conteneur k6.
  rmSync(RUN_DIR, { recursive: true, force: true });
  mkdirSync(RUN_DIR, { recursive: true });
  rmSync(REPORT_DIR, { recursive: true, force: true });
  mkdirSync(REPORT_DIR, { recursive: true });
  // Pourquoi 777 : k6 tourne sous un autre utilisateur dans son conteneur et
  // doit écrire son résumé ; dossier de la CI, sans donnée réelle.
  chmodSync(REPORT_DIR, 0o777);

  // Act : k6, et pendant le pic deux envois de l'expéditrice. Le fichier des
  // sessions est écrit dans le `try` : il est effacé quoi qu'il arrive.
  let exitCode: number;
  const uploadDurations: number[] = [];
  try {
    writeFileSync(
      path.join(RUN_DIR, 'data.json'),
      JSON.stringify({
        baseUrl: target,
        recipients,
        signIn,
        iterations: ITERATIONS,
        signInRate: SIGN_IN_RATE,
      }),
      { mode: 0o644 },
    );
    const k6 = runK6();
    for (const [hue, when] of [
      [100, '2099-12-03T08:00'],
      [160, '2099-12-04T08:00'],
    ] as const) {
      uploadDurations.push(await timedUpload(page, hue, when));
    }
    exitCode = await k6;
  } finally {
    rmSync(RUN_DIR, { recursive: true, force: true });
  }

  // Assert 1 : seuils k6 (aucune 5xx, toutes les vérifications réussies).
  const summaryPath = path.join(REPORT_DIR, 'summary.json');
  expect(existsSync(summaryPath), 'résumé k6 écrit').toBe(true);
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as K6Summary;
  const thresholds = Object.entries(summary.metrics).flatMap(([metric, entry]) =>
    Object.entries(entry.thresholds ?? {}).map(([rule, result]) => ({ metric, rule, ...result })),
  );
  const serverErrors = summary.metrics['lueur_server_errors']?.values['count'] ?? 0;
  const checks = summary.metrics['checks']?.values ?? {};

  // Rapport, écrit avant les assertions pour rester disponible en cas d'échec.
  const lines = [
    '# Tests de charge — rapport de la passe',
    '',
    `Destinataires simultanés : ${String(RECIPIENTS)} ; passages par destinataire : ${String(ITERATIONS)} ;`,
    `rafale de connexions : ${String(SIGN_IN_RATE)} par seconde pendant 30 s.`,
    '',
    'Durées en millisecondes, mesurées sur la machine de la CI (application, pile Supabase et k6',
    'sur la même machine) : utiles pour comparer deux passes, pas pour prédire la production.',
    '',
    '| Étape | Médiane | p95 | p99 | Max |',
    '| --- | --- | --- | --- | --- |',
    ...STEPS.map((step) =>
      reportRow(
        step.label,
        summary.metrics[step.metric]?.values as unknown as TrendValues | undefined,
      ),
    ),
    '',
    `Requêtes HTTP : ${String(summary.metrics['http_reqs']?.values['count'] ?? 0)} ;` +
      ` erreurs serveur (5xx) : ${String(serverErrors)} ;` +
      ` vérifications réussies : ${String(checks['passes'] ?? 0)} / ${String((checks['passes'] ?? 0) + (checks['fails'] ?? 0))}.`,
    `Envois de l'expéditrice pendant le pic : ${uploadDurations.map((ms) => `${String(Math.round(ms / 1000))} s`).join(', ')}.`,
    '',
    '| Seuil | Règle | Tenu |',
    '| --- | --- | --- |',
    ...thresholds.map((t) => `| ${t.metric} | ${t.rule} | ${t.ok ? 'oui' : '**non**'} |`),
    '',
  ];
  writeFileSync(path.join(REPORT_DIR, 'report.md'), lines.join('\n'), { mode: 0o644 });

  expect(thresholds.length, 'seuils k6 évalués').toBeGreaterThan(0);
  expect(
    thresholds.filter((t) => !t.ok).map((t) => `${t.metric} ${t.rule}`),
    'seuils k6 franchis',
  ).toEqual([]);
  expect(serverErrors).toBe(0);
  expect(exitCode, 'code de sortie de k6').toBe(0);

  // Assert 2 : dans chaque calendrier, la photo de demain n'a jamais été
  // livrée ni gelée ; la photo ouverte a un seul événement de première
  // livraison malgré les accès simultanés.
  for (const calendar of calendars) {
    const [future = ''] = sqlRows(
      `select (first_delivered_at is null)::text from public.items
        where id = '${calendar.futureItemId}';`,
    );
    expect(future, 'photo de demain jamais livrée').toBe('true');
    expect(
      sqlRows(
        `select count(*) from audit.audit_log
          where action = 'item_first_delivered' and target_id = '${calendar.openItemId}';`,
      ),
    ).toEqual(['1']);
  }

  // Assert 3 : les deux envois de l'expéditrice ont abouti pendant le pic.
  expect(uploadDurations).toHaveLength(2);
  expect(
    sqlRows(
      `select count(*) from public.items where calendar_id = '${sqlUuid(uploadCalendar.calendarId)}';`,
    ),
  ).toEqual(['4']);
  await templateDevice.context.close();
});
