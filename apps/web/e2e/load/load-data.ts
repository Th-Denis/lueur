/**
 * Préparation des données des tests de charge (étape 8d-2, ADR 0044, D3).
 *
 * Rôle : à partir d'UN destinataire réel, créé par le vrai parcours
 * (inscription, clés, appareil vérifié, contact, ajout au calendrier),
 * fabrique les autres destinataires en recopiant ses lignes en base, avec
 * pour chacun un vrai compte Supabase Auth et une vraie session.
 *
 * Pourquoi recopier plutôt que refaire le parcours 100 fois : chaque compte
 * coûte une dérivation Argon2id et une dizaine d'écrans (environ 30 s) ; la
 * charge porte sur la révélation, pas sur l'inscription (déjà couverte par
 * les e2e). Le serveur ne déchiffre rien : une copie de la clé enveloppée du
 * modèle suffit pour que la révélation se comporte exactement comme pour lui.
 *
 * Pourquoi suspendre les triggers applicatifs (`DISABLE TRIGGER USER`) des
 * six tables copiées, le temps de la seule transaction de copie : ils
 * imposent un ordre et des preuves (appareil vérifié par un défi signé,
 * contact par invitation acceptée) qu'une copie n'a pas à rejouer. Les clés
 * étrangères (triggers système) et les contraintes CHECK, NOT NULL et UNIQUE
 * restent vérifiées ; la transaction réactive les triggers avant de valider.
 * Base locale seulement (CI ou poste de développement). Chaque copie est ensuite validée par une
 * vraie révélation (voir le harnais).
 *
 * Sécurité : clé `service_role` de DÉVELOPPEMENT de la pile locale (lue par
 * `supabase status`), jamais une clé réelle ; aucune de ces fonctions ne
 * peut viser la production (adresse locale en dur).
 */
import { createServerClient } from '@supabase/ssr';
import { expect } from '@playwright/test';

import { localSupabaseEnvironment } from '../../scripts/local-supabase-config.mjs';
import {
  decodeJwtPayload,
  randomSuffix,
  SUPABASE_URL,
  TEST_PASSWORD,
} from '../support/local-stack';
import { runSql, sqlUuid } from '../support/photo-flows';

/** Nom du cookie de session de l'application (src/server/supabase/clients.ts). */
const SESSION_COOKIE_NAME = '__Host-lueur-session';

/**
 * Clés de développement de la pile locale (celles de `supabase status`).
 *
 * @returns La clé publique et la clé `service_role` de développement.
 * @throws {Error} si la pile locale n'est pas démarrée
 *   (`localSupabaseEnvironment`), ou échec d'assertion Playwright si l'une
 *   des clés est vide.
 */
function localKeys(): { anonKey: string; serviceRoleKey: string } {
  const environment = localSupabaseEnvironment({ siteUrl: 'http://127.0.0.1' });
  const anonKey = environment['SUPABASE_ANON_KEY'] ?? '';
  const serviceRoleKey = environment['SUPABASE_SERVICE_ROLE_KEY'] ?? '';
  expect(anonKey).not.toBe('');
  expect(serviceRoleKey).not.toBe('');
  return { anonKey, serviceRoleKey };
}

/** Destinataire fabriqué : identité et en-tête Cookie de sa session. */
export interface ClonedRecipient {
  readonly userId: string;
  readonly cookie: string;
  /** Rang du calendrier dont il est destinataire (dans `calendarIds`). */
  readonly calendarIndex: number;
}

/**
 * Crée un compte confirmé par l'API d'administration de la pile locale.
 *
 * @param email - Adresse du compte.
 * @param serviceRoleKey - Clé de développement.
 * @returns L'identifiant du compte.
 */
async function createConfirmedUser(email: string, serviceRoleKey: string): Promise<string> {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD, email_confirm: true }),
  });
  expect(response.status, 'création du compte de charge').toBe(200);
  const body = (await response.json()) as { id?: unknown };
  return sqlUuid(String(body.id));
}

/**
 * Ouvre une session par mot de passe et rend l'en-tête Cookie que le site
 * aurait posé.
 *
 * Pourquoi le client `@supabase/ssr` : c'est lui que le site utilise ; il
 * produit le cookie au format exact (préfixe `base64-`, découpage en
 * morceaux `.0`, `.1`…), sans le recoder à la main.
 *
 * @param email - Adresse du compte.
 * @param anonKey - Clé publique de développement.
 * @returns L'en-tête Cookie et l'identifiant de la session.
 */
async function signInForCookie(
  email: string,
  anonKey: string,
): Promise<{ cookie: string; sessionId: string }> {
  const jar = new Map<string, string>();
  const client = createServerClient(SUPABASE_URL, anonKey, {
    cookieOptions: { name: SESSION_COOKIE_NAME },
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const { name, value } of cookies) {
          if (value === '') {
            jar.delete(name);
          } else {
            jar.set(name, value);
          }
        }
      },
    },
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password: TEST_PASSWORD });
  // Message générique : l'erreur de GoTrue pourrait citer l'adresse.
  expect(error === null, 'ouverture de session du compte de charge').toBe(true);
  const accessToken = data.session?.access_token ?? '';
  const sessionId = sqlUuid(String(decodeJwtPayload(accessToken)['session_id']));
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  // Booléen plutôt que `toContain` : un échec afficherait sinon le cookie.
  expect(cookie.includes(SESSION_COOKIE_NAME), 'cookie de session posé').toBe(true);
  return { cookie, sessionId };
}

/**
 * SQL de copie d'un destinataire : profil, appareil vérifié lié à la
 * nouvelle session, jeu de clés (clés publiques aléatoires, uniques), contact
 * dans les deux sens, place de destinataire et clés enveloppées des items.
 *
 * `jsonb_populate_record` recopie la ligne du modèle en ne changeant que les
 * colonnes citées : la copie suit le schéma sans lister ses colonnes.
 *
 * @param template - Destinataire modèle.
 * @param senderId - Expéditrice (contact du modèle).
 * @param calendarId - Calendrier.
 * @param clone - Nouveau compte, sa session et son pseudo.
 * @returns Le bloc SQL.
 */
function cloneSql(
  template: string,
  senderId: string,
  calendarId: string,
  clone: { userId: string; sessionId: string; pseudo: string },
): string {
  const t = sqlUuid(template);
  const a = sqlUuid(senderId);
  const c = sqlUuid(calendarId);
  const n = sqlUuid(clone.userId);
  const s = sqlUuid(clone.sessionId);
  expect(clone.pseudo).toMatch(/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/);
  // 32 octets aléatoires, sans extension : deux empreintes md5 de valeurs
  // aléatoires (seule l'unicité compte, ces clés ne servent à rien).
  const randomKey = String.raw`'\x' || md5(random()::text) || md5(random()::text)`;
  return `
do $clone$
declare
  v_device uuid := private.uuid_generate_v7();
begin
  insert into public.profiles
    select (jsonb_populate_record(p, jsonb_build_object(
      'user_id', '${n}', 'pseudo', '${clone.pseudo}', 'key_bootstrap_session_id', null))).*
      from public.profiles p where p.user_id = '${t}';
  insert into public.devices
    select (jsonb_populate_record(d, jsonb_build_object(
      'id', v_device, 'user_id', '${n}', 'session_id', '${s}', 'name', 'Charge'))).*
      from public.devices d
     where d.user_id = '${t}' and d.verified_at is not null and d.revoked_at is null
     order by d.created_at limit 1;
  insert into public.user_keys
    select (jsonb_populate_record(k, jsonb_build_object(
      'id', private.uuid_generate_v7(), 'user_id', '${n}', 'published_by_device_id', v_device,
      'enc_public_key', ${randomKey}, 'sign_public_key', ${randomKey}))).*
      from public.user_keys k where k.user_id = '${t}' and k.superseded_at is null;
  insert into public.contacts
    select (jsonb_populate_record(x, jsonb_build_object(
      'owner_id', case when x.owner_id = '${t}' then '${n}'::uuid else x.owner_id end,
      'contact_id', case when x.contact_id = '${t}' then '${n}'::uuid else x.contact_id end,
      'verified_key_id', null, 'verification_signature', null, 'verified_at', null))).*
      from public.contacts x
     where (x.owner_id = '${t}' and x.contact_id = '${a}')
        or (x.owner_id = '${a}' and x.contact_id = '${t}');
  insert into public.calendar_recipients
    select (jsonb_populate_record(r, jsonb_build_object('recipient_id', '${n}'))).*
      from public.calendar_recipients r
     where r.calendar_id = '${c}' and r.recipient_id = '${t}';
  insert into public.item_keys
    select (jsonb_populate_record(k, jsonb_build_object('recipient_id', '${n}'))).*
      from public.item_keys k join public.items i on i.id = k.item_id
     where i.calendar_id = '${c}' and k.recipient_id = '${t}';
end
$clone$;`;
}

/** Tables copiées, dans l'ordre des clés étrangères. */
const CLONED_TABLES = [
  'public.profiles',
  'public.devices',
  'public.user_keys',
  'public.contacts',
  'public.calendar_recipients',
  'public.item_keys',
] as const;

/**
 * Exécute un lot de copies dans une transaction, triggers applicatifs des
 * tables copiées suspendus puis réactivés avant la validation.
 *
 * Pourquoi `postgres` suffit : il possède ces tables (migrations) ; il n'est
 * pas superutilisateur dans Supabase, d'où ce choix plutôt que
 * `session_replication_role`, qui suspendrait aussi les clés étrangères.
 *
 * @param blocks - Blocs SQL produits par `cloneSql`.
 */
function runCloneBatch(blocks: readonly string[]): void {
  const toggle = (state: 'disable' | 'enable'): string[] =>
    CLONED_TABLES.map((table) => `alter table ${table} ${state} trigger user;`);
  runSql(['begin;', ...toggle('disable'), ...blocks, ...toggle('enable'), 'commit;'].join('\n'));
}

/**
 * Fabrique `count` destinataires à partir du modèle.
 *
 * Chaque copie devient destinataire d'un seul calendrier, à tour de rôle :
 * la limite de destinataires par calendrier (`CALENDAR_MAX_RECIPIENTS`),
 * imposée par un trigger suspendu pendant la copie, reste ainsi respectée.
 *
 * @param options - Modèle, expéditrice, calendriers et nombre de copies.
 * @returns Les destinataires, avec l'en-tête Cookie de leur session.
 */
export async function cloneRecipients(options: {
  readonly templateId: string;
  readonly senderId: string;
  readonly calendarIds: readonly string[];
  readonly count: number;
}): Promise<ClonedRecipient[]> {
  const { anonKey, serviceRoleKey } = localKeys();
  const run = randomSuffix()
    .replaceAll(/[^a-z0-9]/g, '')
    .slice(0, 8);
  const clones: ClonedRecipient[] = [];
  let pending: string[] = [];
  for (let index = 0; index < options.count; index += 1) {
    const email = `charge-${run}-${String(index)}@example.test`;
    const userId = await createConfirmedUser(email, serviceRoleKey);
    const { cookie, sessionId } = await signInForCookie(email, anonKey);
    const calendarIndex = index % options.calendarIds.length;
    pending.push(
      cloneSql(options.templateId, options.senderId, options.calendarIds[calendarIndex] ?? '', {
        userId,
        sessionId,
        pseudo: `ch-${run}-${String(index)}`,
      }),
    );
    clones.push({ userId, cookie, calendarIndex });
    // Par lots : un argument de ligne de commande est borné (128 Kio sous
    // Linux) et chaque bloc fait environ 2 Kio.
    if (pending.length === 20) {
      runCloneBatch(pending);
      pending = [];
    }
  }
  if (pending.length > 0) {
    runCloneBatch(pending);
  }
  return clones;
}
