import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { getUser, requireTeamManager, type User } from '../team/users.js';
import { randomToken, sha256 } from './secrets.js';

/**
 * API keys let other apps (a website, a shop, Claude or Codex through MCP) send data to SAM.
 * Only a hash is stored; the full key is shown once, when it's created.
 *
 * A key for "events" can only add people and events. One that reads or changes SAM stands for a
 * person on the team: it never sees or does more than their role, and it stops when they do.
 */
export const API_ACCESS = ['events', 'read', 'change'] as const;
export type ApiAccess = (typeof API_ACCESS)[number];

/** The parts a key can be limited to, as people know them. */
export const API_PARTS = {
  people: 'Contacts, companies, notes and activities',
  sales: 'Deals and pipelines',
  work: 'Tasks, projects and time',
  support: 'Support tickets and equipment',
  money: 'Products, quotes, invoices, orders and expenses',
  records: 'Your own kinds of records',
  events: 'Sending people and events to SAM',
} as const;
export type ApiPart = keyof typeof API_PARTS;

export interface ApiKey {
  id: string;
  name: string;
  /** The first characters, so people can tell keys apart. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  access: ApiAccess;
  /** Who it stands for; null for keys that only send events. */
  userId: string | null;
  /** The parts it reaches; null for everything its person may use. */
  parts: ApiPart[] | null;
  /** Whether it may send to customers and run automations. */
  maySend: boolean;
}

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  access: ApiAccess;
  user_id: string | null;
  parts: string | null;
  may_send: number;
}

const KEY_PREFIX = 'sam_';

function fromRow(r: KeyRow): ApiKey {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
    access: r.access,
    userId: r.user_id,
    parts: r.parts === null ? null : (JSON.parse(r.parts) as ApiPart[]),
    maySend: r.may_send === 1,
  };
}

const keySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    access: z.enum(API_ACCESS).default('events'),
    userId: z.string().min(1).nullable().default(null),
    parts: z
      .array(z.enum(Object.keys(API_PARTS) as ApiPart[]))
      .min(1, 'pick at least one part')
      .nullable()
      .default(null),
    maySend: z.boolean().default(false),
  })
  .strict();
export type ApiKeyInput = z.input<typeof keySchema>;

/** People make keys for themselves; one that stands for somebody else takes the owner. */
function standsFor(ctx: Ctx, userId: string | null): string {
  const self = ctx.actor?.kind === 'user' ? ctx.actor.id : null;
  const id = userId ?? self;
  if (id === null) throw new SamError('VALIDATION', 'Choose whose role the key has');
  if (id !== self) requireTeamManager(ctx);
  if (getUser(ctx, id).disabledAt !== null) {
    throw new SamError('CONFLICT', 'That person can no longer sign in');
  }
  return id;
}

export function createApiKey(ctx: Ctx, input: ApiKeyInput): { key: string; apiKey: ApiKey } {
  const v = parseInput(keySchema, input, 'API key');
  const events = v.access === 'events';
  const key = `${KEY_PREFIX}${randomToken(24)}`;
  const row: KeyRow = {
    id: ctx.newId(),
    name: v.name,
    prefix: key.slice(0, 10),
    key_hash: sha256(key),
    created_at: timestamp(ctx),
    last_used_at: null,
    revoked_at: null,
    access: v.access,
    user_id: events ? null : standsFor(ctx, v.userId),
    parts: events || v.parts === null ? null : JSON.stringify([...new Set(v.parts)]),
    may_send: v.access === 'change' && v.maySend ? 1 : 0,
  };
  ctx.db
    .prepare(
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_used_at, revoked_at,
         access, user_id, parts, may_send)
       VALUES (@id, @name, @prefix, @key_hash, @created_at, @last_used_at, @revoked_at,
         @access, @user_id, @parts, @may_send)`,
    )
    .run(row);
  audit(ctx, {
    action: 'api_key.created',
    objectType: 'api_key',
    objectId: row.id,
    summary: `Created API key “${row.name}” (${row.prefix}…)`,
  });
  return { key, apiKey: fromRow(row) };
}

export function listApiKeys(ctx: Ctx): ApiKey[] {
  return (ctx.db.prepare('SELECT * FROM api_keys ORDER BY id').all() as KeyRow[]).map(fromRow);
}

export function revokeApiKey(ctx: Ctx, id: string): ApiKey {
  const row = ctx.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as KeyRow | undefined;
  if (row === undefined) throw notFound('API key', id);
  if (row.revoked_at === null) {
    ctx.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(timestamp(ctx), id);
    audit(ctx, {
      action: 'api_key.revoked',
      objectType: 'api_key',
      objectId: id,
      summary: `Revoked API key “${row.name}”`,
    });
  }
  return fromRow(ctx.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as KeyRow);
}

/** Checks a presented key. Throws UNAUTHORIZED for unknown or revoked keys. */
export function authenticateApiKey(ctx: Ctx, presented: string | undefined): ApiKey {
  const fail = () => new SamError('UNAUTHORIZED', 'A valid API key is required');
  if (presented?.startsWith(KEY_PREFIX) !== true) throw fail();
  // Lookup by hash: the hash, not the key, is compared, so timing reveals nothing useful.
  const row = ctx.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(sha256(presented)) as
    KeyRow | undefined;
  if (row?.revoked_at !== null) throw fail();
  ctx.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(timestamp(ctx), row.id);
  return fromRow({ ...row, last_used_at: timestamp(ctx) });
}

/** Refuses a key that may not add people and events (one that only reads, or other parts). */
export function assertMaySendEvents(key: ApiKey): void {
  if (key.access === 'read' || (key.parts !== null && !key.parts.includes('events'))) {
    throw new SamError('FORBIDDEN', 'This key may not send people and events to SAM');
  }
}

/** Who a key stands for. Throws once they can no longer sign in, or for a key without anyone. */
export function apiKeyUser(ctx: Ctx, key: ApiKey): User {
  if (key.userId === null) {
    throw new SamError('FORBIDDEN', 'This key can only send people and events to SAM');
  }
  const user = getUser(ctx, key.userId);
  if (user.disabledAt !== null) {
    throw new SamError('UNAUTHORIZED', 'The person this key stands for can no longer sign in');
  }
  return user;
}

// ---- Safe repeats ---------------------------------------------------------------------------

/** How long a repeated request gets the first one's answer. */
export const REPEAT_HOURS = 24;

export interface ApiAnswer {
  status: number;
  answer: string | null;
}

/**
 * Starts a request that carries a repeat key. Null: go ahead. Otherwise the answer the first
 * one got. The same key on a different request, or while the first one is running, is refused.
 */
export function startRepeatable(
  ctx: Ctx,
  keyId: string,
  repeatKey: string,
  request: string,
): ApiAnswer | null {
  const hash = sha256(request);
  const since = new Date(ctx.now().getTime() - REPEAT_HOURS * 3_600_000).toISOString();
  ctx.db.prepare('DELETE FROM api_answers WHERE created_at < ?').run(since);
  const made = ctx.db
    .prepare(
      `INSERT INTO api_answers (key_id, repeat_key, request_hash, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(keyId, repeatKey, hash, timestamp(ctx));
  if (made.changes === 1) return null;
  const row = ctx.db
    .prepare('SELECT * FROM api_answers WHERE key_id = ? AND repeat_key = ?')
    .get(keyId, repeatKey) as {
    request_hash: string;
    status: number | null;
    answer: string | null;
  };
  if (row.request_hash !== hash) {
    throw new SamError('CONFLICT', 'That Idempotency-Key was already used for another request');
  }
  if (row.status === null) {
    throw new SamError(
      'CONFLICT',
      'The first request with that Idempotency-Key has not finished. Look whether the change was made before you try again.',
    );
  }
  return { status: row.status, answer: row.answer };
}

/** Keeps the answer for a repeat; null when nothing was changed, so it may be tried again. */
export function endRepeatable(
  ctx: Ctx,
  keyId: string,
  repeatKey: string,
  answer: ApiAnswer | null,
): void {
  if (answer === null) {
    ctx.db
      .prepare('DELETE FROM api_answers WHERE key_id = ? AND repeat_key = ?')
      .run(keyId, repeatKey);
    return;
  }
  ctx.db
    .prepare('UPDATE api_answers SET status = ?, answer = ? WHERE key_id = ? AND repeat_key = ?')
    .run(answer.status, answer.answer, keyId, repeatKey);
}
