import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { randomToken, sha256 } from './secrets.js';

/**
 * API keys let other apps (a website, a shop, Claude or Codex through MCP) send data to SAM.
 * Only a hash is stored; the full key is shown once, when it's created.
 */
export interface ApiKey {
  id: string;
  name: string;
  /** The first characters, so people can tell keys apart. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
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
  };
}

export function createApiKey(ctx: Ctx, input: { name: string }): { key: string; apiKey: ApiKey } {
  const v = parseInput(
    z.object({ name: z.string().trim().min(1).max(100) }).strict(),
    input,
    'API key',
  );
  const key = `${KEY_PREFIX}${randomToken(24)}`;
  const row: KeyRow = {
    id: ctx.newId(),
    name: v.name,
    prefix: key.slice(0, 10),
    key_hash: sha256(key),
    created_at: timestamp(ctx),
    last_used_at: null,
    revoked_at: null,
  };
  ctx.db
    .prepare(
      `INSERT INTO api_keys (id, name, prefix, key_hash, created_at, last_used_at, revoked_at)
       VALUES (@id, @name, @prefix, @key_hash, @created_at, @last_used_at, @revoked_at)`,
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
