/**
 * Scan dynamique OWASP ZAP de la copie de l'application (étape 8d-1,
 * ADR 0043).
 *
 * Rôle :
 * 1. créer un compte de test complet (inscription confirmée, pseudo, clés :
 *    appareil vérifié), comme un vrai utilisateur, dans la pile locale ;
 * 2. lancer ZAP (image officielle épinglée par empreinte) avec le plan
 *    versionné `apps/web/zap/plan.yaml` et les cookies de cette session ;
 * 3. lire le rapport et échouer s'il reste une alerte de risque élevé ou moyen
 *    (ADR 0043, D4), en listant chaque alerte (règle, risque, URL) ;
 * 4. vérifier que la session était encore valide à la fin : sinon, la partie
 *    connectée n'aurait pas vraiment été scannée.
 *
 * Exécuté seulement par `pnpm --filter @lueur/web test:zap` (configuration
 * `playwright.zap.config.ts`), dans le job `zap` de la CI, sous Linux
 * (`--network host` : ZAP joint l'application sur 127.0.0.1).
 *
 * Données : uniquement un compte jetable de la pile locale. Le cookie de
 * session passe à ZAP par une variable d'environnement du processus Docker,
 * jamais dans la ligne de commande ni dans les journaux.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import {
  assignUniqueIp,
  choosePseudo,
  newTestPseudo,
  signUpAndConfirm,
} from '../support/auth-flows';
import { newTestEmail } from '../support/local-stack';

/**
 * Image officielle de ZAP, canal `stable`, épinglée par l'empreinte de son
 * index multi-plateforme (règle 9 ; construite le 2026-11-29, ADR 0043, D2).
 * Mise à jour : relire les notes de version, puis remplacer l'empreinte.
 */
const ZAP_IMAGE =
  'ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c';

/** Dossier monté dans le conteneur (`/zap/wrk`) : plan et rapports. */
const ZAP_DIR = fileURLToPath(new URL('../../zap', import.meta.url));

/** Dossier des rapports, ignoré par git, conservé comme artefact de la CI. */
const REPORT_DIR = path.join(ZAP_DIR, 'report');

/**
 * Origine écrite en dur dans la règle `replacer` du plan (ZAP ne remplace pas
 * les variables dans ce champ) : le test refuse de lancer le scan si
 * l'application n'est pas à cette adresse, sinon la session ne serait jamais
 * envoyée et la partie connectée ne serait pas scannée.
 */
const ZAP_SESSION_ORIGIN = 'http://127.0.0.1:3100';

/** Risques bloquants dans le rapport JSON de ZAP (`riskcode`). */
const BLOCKING_RISK_CODES = new Set(['3', '2']);

/** Alerte telle que l'écrit le modèle `traditional-json` de ZAP. */
interface ZapAlert {
  readonly pluginid: string;
  readonly name: string;
  readonly riskcode: string;
  readonly riskdesc: string;
  readonly instances?: readonly { readonly uri: string; readonly method: string }[];
}

/** Rapport `traditional-json` de ZAP (champs utiles seulement). */
interface ZapReport {
  readonly site?: readonly { readonly alerts?: readonly ZapAlert[] }[];
}

/**
 * Lance ZAP et attend sa fin.
 *
 * Pourquoi `--network host` : l'application écoute sur 127.0.0.1 du
 * runner ; le réseau de l'hôte la rend joignable sans l'exposer ailleurs.
 * Pourquoi `-e NOM` sans valeur : Docker lit la valeur dans l'environnement du
 * processus, ce qui garde le cookie hors de la ligne de commande.
 *
 * @param target - Origine de l'application.
 * @param cookieHeader - En-tête Cookie de la session de test.
 * @returns Le code de sortie de ZAP.
 */
function runZap(target: string, cookieHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'host',
        '-v',
        `${ZAP_DIR}:/zap/wrk:rw`,
        '-e',
        'LUEUR_ZAP_TARGET',
        '-e',
        'LUEUR_ZAP_COOKIE',
        ZAP_IMAGE,
        'zap.sh',
        '-cmd',
        '-autorun',
        '/zap/wrk/plan.yaml',
      ],
      {
        env: { ...process.env, LUEUR_ZAP_TARGET: target, LUEUR_ZAP_COOKIE: cookieHeader },
        stdio: ['ignore', 'inherit', 'inherit'],
      },
    );
    child.on('error', reject);
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
}

/**
 * Alertes bloquantes du rapport, une ligne lisible par alerte.
 *
 * @param report - Rapport JSON de ZAP.
 * @returns Les lignes « [risque] règle (id) : méthode URL », triées.
 */
function blockingAlerts(report: ZapReport): string[] {
  const lines = (report.site ?? []).flatMap((site) =>
    (site.alerts ?? [])
      .filter((alert) => BLOCKING_RISK_CODES.has(alert.riskcode))
      .flatMap((alert) =>
        (alert.instances ?? [{ uri: '?', method: '?' }]).map(
          (instance) =>
            `[${alert.riskdesc}] ${alert.name} (${alert.pluginid}) : ${instance.method} ${instance.uri}`,
        ),
      ),
  );
  return [...new Set(lines)].sort();
}

test('scan OWASP ZAP sans alerte de risque élevé ou moyen', async ({ page, context, baseURL }) => {
  // Arrange : compte complet, appareil vérifié (comme un vrai utilisateur).
  const target = baseURL ?? 'http://127.0.0.1:3100';
  expect(target).toBe(ZAP_SESSION_ORIGIN);
  expect(readFileSync(path.join(ZAP_DIR, 'plan.yaml'), 'utf8')).toContain(
    `url: ^${ZAP_SESSION_ORIGIN.replaceAll('.', String.raw`\.`)}/`,
  );
  await assignUniqueIp(context);
  await signUpAndConfirm(page, newTestEmail('zap'));
  await choosePseudo(page, newTestPseudo('zap'));
  const cookies = await context.cookies(target);
  expect(cookies.length).toBeGreaterThan(0);
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');

  // Dossier des rapports écrit par l'utilisateur `zap` du conteneur (autre
  // identifiant que celui du runner) : droits ouverts sur ce seul dossier
  // jetable, qui ne contient que des données de test.
  rmSync(REPORT_DIR, { recursive: true, force: true });
  mkdirSync(REPORT_DIR, { recursive: true });
  chmodSync(REPORT_DIR, 0o777);

  // Act
  const exitCode = await runZap(target, cookieHeader);

  // Assert : le plan s'est déroulé (0 = succès, 2 = avertissements seuls).
  expect([0, 2]).toContain(exitCode);
  const reportPath = path.join(REPORT_DIR, 'zap-report.json');
  expect(existsSync(reportPath)).toBe(true);
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as ZapReport;
  expect(blockingAlerts(report), 'alertes ZAP de risque élevé ou moyen').toEqual([]);

  // La session de ZAP était toujours valide : la partie connectée a bien été
  // scannée (une redirection vers /connexion signalerait le contraire).
  const response = await fetch(`${target}/espace`, {
    headers: { cookie: cookieHeader },
    redirect: 'manual',
  });
  expect(response.status).toBe(200);
});
