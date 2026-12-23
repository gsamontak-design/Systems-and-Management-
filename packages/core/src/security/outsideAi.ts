import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { Db } from '../db/database.js';
import { audit } from '../team/audit.js';
import { can, getUser, type User } from '../team/users.js';
import { getDoor } from './outsideAccess.js';
import { hmacSha256, randomToken, safeEqual, sha256, workspaceSecret } from './secrets.js';

/**
 * Online AI apps (Claude, ChatGPT) that somebody lets into SAM, with OAuth 2.1 as the Model
 * Context Protocol asks for it. This computer decides everything; the relay only passes the
 * requests on. Nobody types a SAM password online: the app's page shows a short code, and
 * the person types that into SAM here and says what the app may do.
 */
export const AI_SCOPES = { read: 'sam.read', ask: 'sam.ask_for_changes' } as const;

export interface AiClient {
  id: string;
  name: string;
  redirectUris: string[];
}

const loopback = (u: URL) =>
  u.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
const redirectSchema = z
  .string()
  .max(1000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.hash === '' && u.username === '' && (u.protocol === 'https:' || loopback(u));
    } catch {
      return false;
    }
  }, 'redirect_uris must be https addresses');
const clientSchema = z.object({
  client_name: z.string().trim().min(1).max(60).catch('An AI app'),
  redirect_uris: z.array(redirectSchema).min(1).max(5),
});

const sign = (ctx: Ctx, text: string) =>
  hmacSha256(workspaceSecret(ctx, 'outside_ai_secret'), text).slice(0, 43);

/** Registers an app. What it said is signed into its id, so nothing piles up here. */
export function registerAiClient(ctx: Ctx, input: unknown): AiClient {
  const v = parseInput(clientSchema, input, 'app');
  const said = Buffer.from(JSON.stringify([v.client_name, v.redirect_uris])).toString('base64url');
  const id = `sam.${said}.${sign(ctx, said)}`;
  return { id, name: v.client_name, redirectUris: v.redirect_uris };
}

/** The app behind an id SAM gave out, or null. */
export function knownAiClient(ctx: Ctx, id: string): AiClient | null {
  const [, said, signature] = /^sam\.([\w-]+)\.([0-9a-f]{43})$/.exec(id) ?? [];
  if (said === undefined || signature === undefined || !safeEqual(sign(ctx, said), signature)) {
    return null;
  }
  const [name, redirectUris] = JSON.parse(Buffer.from(said, 'base64url').toString()) as [
    string,
    string[],
  ];
  return { id, name, redirectUris };
}

/** An app described by a document at its own address (which is then its id). */
export function aiClientFromDocument(id: string, document: unknown): AiClient {
  if ((document as { client_id?: unknown } | null)?.client_id !== id) {
    throw new SamError('VALIDATION', 'The app’s own description is about another app');
  }
  const v = parseInput(clientSchema, document, 'app');
  return { id, name: v.client_name, redirectUris: v.redirect_uris };
}

// ---- Asking to be let in --------------------------------------------------------------------

interface Asking {
  client: AiClient;
  redirectUri: string;
  challenge: string;
  state: string | null;
  resource: string;
  /** What the app's page shows and the person types into SAM. */
  shown: string;
  until: number;
  wantsChanges: boolean;
  answer: { userId: string; changes: boolean } | 'no' | null;
}
interface Memory {
  asking: Map<string, Asking>;
  /** One-time codes, by hash. */
  codes: Map<string, Asking & { codeUntil: number }>;
}
// In memory only: whatever is half done when SAM closes is simply asked again.
const memories = new WeakMap<Db, Memory>();
function memory(ctx: Ctx): Memory {
  const m: Memory = memories.get(ctx.db) ?? { asking: new Map(), codes: new Map() };
  memories.set(ctx.db, m);
  const now = ctx.now().getTime();
  for (const [k, a] of m.asking) if (a.until <= now) m.asking.delete(k);
  for (const [k, c] of m.codes) if (c.codeUntil <= now) m.codes.delete(k);
  return m;
}

const ASK_MS = 10 * 60_000;
const MAX_ASKING = 50;
const CODE_MS = 60_000;
const LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Whether an app's address to return to is one it registered; a local one may change its port. */
export function redirectFits(client: AiClient, uri: string): boolean {
  if (client.redirectUris.includes(uri)) return true;
  if (!redirectSchema.safeParse(uri).success) return false;
  const u = new URL(uri);
  if (!loopback(u)) return false;
  return client.redirectUris.some((r) => {
    const known = new URL(r);
    known.port = u.port;
    return loopback(known) && known.href === u.href;
  });
}

export function askToConnect(
  ctx: Ctx,
  client: AiClient,
  input: {
    redirectUri: string;
    challenge: string;
    state: string | null;
    resource: string;
    scope: string;
  },
): { id: string; shown: string } {
  const m = memory(ctx);
  if (m.asking.size >= MAX_ASKING) {
    throw new SamError('RATE_LIMITED', 'Too many apps are asking at once; try again later');
  }
  const id = randomToken(32);
  const letters = [...randomBytes(8)].map((b) => LETTERS[b % LETTERS.length] ?? '').join('');
  const shown = `${letters.slice(0, 4)}-${letters.slice(4)}`;
  m.asking.set(id, {
    client,
    redirectUri: input.redirectUri,
    challenge: input.challenge,
    state: input.state,
    resource: input.resource,
    shown,
    until: ctx.now().getTime() + ASK_MS,
    wantsChanges: input.scope.split(' ').includes(AI_SCOPES.ask),
    answer: null,
  });
  return { id, shown };
}

function byShown(ctx: Ctx, typed: string): Asking {
  if (!getDoor(ctx, 'ai').open) {
    throw new SamError('CONFLICT', 'The owner has not switched online AI apps on');
  }
  const clean = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const a = [...memory(ctx).asking.values()].find(
    (x) => x.answer === null && x.shown.replace('-', '') === clean,
  );
  if (a === undefined) {
    throw new SamError('NOT_FOUND', 'No app is waiting with that code. Check it, or start again.');
  }
  return a;
}

/** Who is asking, for the person who typed the code. The name is only what the app says. */
export function lookAtAiRequest(
  ctx: Ctx,
  code: string,
): { name: string; returnsTo: string; wantsChanges: boolean; mayAskChanges: boolean } {
  const a = byShown(ctx, code);
  return {
    name: a.client.name,
    returnsTo: new URL(a.redirectUri).host,
    wantsChanges: a.wantsChanges,
    mayAskChanges: getDoor(ctx, 'ai').changes,
  };
}

/** Lets the app in as `user`, or not. */
export function answerAiRequest(
  ctx: Ctx,
  user: User,
  code: string,
  answer: { allow: boolean; changes: boolean },
): void {
  const a = byShown(ctx, code);
  a.answer = answer.allow
    ? { userId: user.id, changes: answer.changes && getDoor(ctx, 'ai').changes }
    : 'no';
  audit(ctx, {
    action: answer.allow ? 'outside_ai.allowed' : 'outside_ai.refused',
    objectType: 'outside_ai_app',
    summary: `${answer.allow ? 'Let in' : 'Refused'} the online AI app “${a.client.name}” (${new URL(a.redirectUri).host})`,
  });
}

/** Where the app's page goes now: still waiting, gone, or back to the app with the answer. */
export function connectAnswer(
  ctx: Ctx,
  id: string,
  issuer: string,
):
  | { state: 'waiting'; shown: string; name: string }
  | { state: 'over' }
  | { state: 'go'; to: string } {
  const m = memory(ctx);
  const a = m.asking.get(id);
  if (a === undefined) return { state: 'over' };
  if (a.answer === null) return { state: 'waiting', shown: a.shown, name: a.client.name };
  m.asking.delete(id);
  const to = new URL(a.redirectUri);
  if (a.answer === 'no') {
    to.searchParams.set('error', 'access_denied');
  } else {
    const code = randomToken(32);
    m.codes.set(sha256(code), { ...a, codeUntil: ctx.now().getTime() + CODE_MS });
    to.searchParams.set('code', code);
  }
  if (a.state !== null) to.searchParams.set('state', a.state);
  to.searchParams.set('iss', issuer);
  return { state: 'go', to: to.href };
}

// ---- Keys -----------------------------------------------------------------------------------

const ACCESS_MS = 3_600_000;
const APP_DAYS = 90;

export interface AiTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

const badGrant = () =>
  new SamError('UNAUTHORIZED', 'This connection has ended. Connect the app again.', {
    details: { oauth: 'invalid_grant' },
  });

const scopeOf = (changes: boolean) =>
  changes ? `${AI_SCOPES.read} ${AI_SCOPES.ask}` : AI_SCOPES.read;

/** Swaps the one-time code for keys. */
export function keysForCode(
  ctx: Ctx,
  input: {
    code: string;
    verifier: string;
    clientId: string;
    redirectUri: string | null;
    resource: string | null;
  },
): AiTokens {
  const { codes } = memory(ctx);
  const hash = sha256(input.code);
  const a = codes.get(hash);
  codes.delete(hash); // Works once, whatever happens next.
  if (
    a === undefined ||
    a.answer === null ||
    a.answer === 'no' ||
    a.client.id !== input.clientId ||
    (input.redirectUri !== null && input.redirectUri !== a.redirectUri) ||
    (input.resource !== null && input.resource !== a.resource) ||
    !/^[\w.~-]{43,128}$/.test(input.verifier) ||
    !safeEqual(Buffer.from(sha256(input.verifier), 'hex').toString('base64url'), a.challenge)
  ) {
    throw badGrant();
  }
  const user = getUser(ctx, a.answer.userId);
  if (user.disabledAt !== null) throw badGrant();
  const access = `samoa_${randomToken(32)}`;
  const refresh = `samor_${randomToken(32)}`;
  const now = ctx.now().getTime();
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO outside_ai_apps (id, user_id, client_id, name, resource, may_ask_changes,
           access_hash, access_until, refresh_hash, created_at, ends_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        user.id,
        a.client.id,
        a.client.name,
        a.resource,
        a.answer !== null && a.answer !== 'no' && a.answer.changes ? 1 : 0,
        sha256(access),
        new Date(now + ACCESS_MS).toISOString(),
        sha256(refresh),
        timestamp(ctx),
        new Date(now + APP_DAYS * 86_400_000).toISOString(),
      );
    audit(ctx, {
      action: 'outside_ai.connected',
      objectType: 'outside_ai_app',
      objectId: id,
      summary: `Connected the online AI app “${a.client.name}” for ${user.name}`,
    });
  })();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_MS / 1000,
    refresh_token: refresh,
    scope: scopeOf(a.answer.changes),
  };
}

interface AppRow {
  id: string;
  user_id: string;
  user_name: string;
  name: string;
  client_id: string;
  resource: string;
  may_ask_changes: number;
  access_until: string;
  created_at: string;
  ends_at: string;
  last_used_at: string | null;
  cut_off_at: string | null;
}
const SELECT = `SELECT a.*, u.name AS user_name FROM outside_ai_apps a JOIN users u ON u.id = a.user_id`;

/** New keys for the old one. An old key used twice was stolen or copied: the app is cut off. */
export function renewKeys(ctx: Ctx, refresh: string, clientId: string): AiTokens {
  const hash = sha256(refresh);
  const row = ctx.db
    .prepare(
      `${SELECT} WHERE (a.refresh_hash = ? OR a.old_refresh_hash = ?) AND a.client_id = ?
         AND a.cut_off_at IS NULL AND a.ends_at > ? AND u.disabled_at IS NULL`,
    )
    .get(hash, hash, clientId, timestamp(ctx)) as (AppRow & { refresh_hash: string }) | undefined;
  if (row === undefined) throw badGrant();
  if (row.refresh_hash !== hash) {
    cutOff(ctx, row, 'an old key was used again');
    throw badGrant();
  }
  const access = `samoa_${randomToken(32)}`;
  const next = `samor_${randomToken(32)}`;
  ctx.db
    .prepare(
      `UPDATE outside_ai_apps SET access_hash = ?, access_until = ?, refresh_hash = ?,
         old_refresh_hash = ? WHERE id = ?`,
    )
    .run(
      sha256(access),
      new Date(ctx.now().getTime() + ACCESS_MS).toISOString(),
      sha256(next),
      hash,
      row.id,
    );
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_MS / 1000,
    refresh_token: next,
    scope: scopeOf(row.may_ask_changes === 1),
  };
}

export interface LetIn {
  appId: string;
  name: string;
  user: User;
  /** Whether it may ask for changes: chosen for it, and still allowed for all. */
  changes: boolean;
}

/** Who an online AI app acts for now, or UNAUTHORIZED. `resource` must be what it was let in to. */
export function letInAi(ctx: Ctx, access: string | undefined, resource: string): LetIn {
  const door = getDoor(ctx, 'ai');
  const row =
    access === undefined || !door.open
      ? undefined
      : (ctx.db
          .prepare(
            `${SELECT} WHERE a.access_hash = ? AND a.access_until > ? AND a.ends_at > ?
               AND a.resource = ? AND a.cut_off_at IS NULL AND u.disabled_at IS NULL`,
          )
          .get(sha256(access), timestamp(ctx), timestamp(ctx), resource) as AppRow | undefined);
  if (row === undefined) throw new SamError('UNAUTHORIZED', 'Connect this app to SAM first');
  ctx.db
    .prepare('UPDATE outside_ai_apps SET last_used_at = ? WHERE id = ?')
    .run(timestamp(ctx), row.id);
  return {
    appId: row.id,
    name: row.name,
    user: getUser(ctx, row.user_id),
    changes: row.may_ask_changes === 1 && door.changes,
  };
}

export interface OutsideAiApp {
  id: string;
  name: string;
  userName: string;
  mayAskChanges: boolean;
  createdAt: string;
  endsAt: string;
  lastUsedAt: string | null;
  cutOffAt: string | null;
}

/** The online AI apps a person let in; for the owner, everyone's. */
export function listOutsideAiApps(ctx: Ctx, user: User): OutsideAiApp[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE ? = 1 OR a.user_id = ? ORDER BY a.cut_off_at IS NOT NULL, a.id DESC`,
      )
      .all(can(user, 'manage_team') ? 1 : 0, user.id) as AppRow[]
  ).map((r) => ({
    id: r.id,
    name: r.name,
    userName: r.user_name,
    mayAskChanges: r.may_ask_changes === 1,
    createdAt: r.created_at,
    endsAt: r.ends_at,
    lastUsedAt: r.last_used_at,
    cutOffAt: r.cut_off_at,
  }));
}

function cutOff(ctx: Ctx, row: AppRow, why: string): void {
  ctx.db
    .prepare('UPDATE outside_ai_apps SET cut_off_at = ? WHERE id = ?')
    .run(timestamp(ctx), row.id);
  audit(ctx, {
    action: 'outside_ai.cut_off',
    objectType: 'outside_ai_app',
    objectId: row.id,
    summary: `Cut off the online AI app “${row.name}” of ${row.user_name}: ${why}`,
  });
}

export function cutOffAiApp(ctx: Ctx, user: User, id: string): void {
  const row = ctx.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as AppRow | undefined;
  if (row === undefined || (row.user_id !== user.id && !can(user, 'manage_team'))) {
    throw notFound('App', id);
  }
  if (row.cut_off_at === null) cutOff(ctx, row, `${user.name} pressed “Cut off”`);
}
