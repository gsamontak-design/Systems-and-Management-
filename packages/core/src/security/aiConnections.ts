import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { can, getUser, type User } from '../team/users.js';
import { randomToken, sha256 } from './secrets.js';

/**
 * AI apps outside SAM (Claude, Codex) connect with a key made for one person. SAM knows who
 * it is from the key alone, so a program can't pick whose name to use, and each key can be
 * stopped without touching the others. Only a hash is stored; the key is shown once.
 */
export interface AiConnection {
  id: string;
  name: string;
  userId: string;
  userName: string;
  /** The first characters, so people can tell keys apart. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface Row {
  id: string;
  user_id: string;
  user_name: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const KEY_PREFIX = 'samai_';
const SELECT = `SELECT a.*, u.name AS user_name FROM ai_connections a JOIN users u ON u.id = a.user_id`;

const fromRow = (r: Row): AiConnection => ({
  id: r.id,
  name: r.name,
  userId: r.user_id,
  userName: r.user_name,
  prefix: r.prefix,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
});

const nameSchema = z.string().trim().min(1).max(60);

/** Makes a key for `user`. They can only ever make one for themselves. */
export function createAiConnection(
  ctx: Ctx,
  user: User,
  name: string,
): { key: string; connection: AiConnection } {
  if (ctx.actor?.kind !== 'user' || ctx.actor.id !== user.id) {
    throw new SamError('FORBIDDEN', 'People connect AI apps for themselves');
  }
  const v = parseInput(nameSchema, name, 'name');
  const key = `${KEY_PREFIX}${randomToken(32)}`;
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO ai_connections (id, user_id, name, prefix, key_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, user.id, v, key.slice(0, 12), sha256(key), timestamp(ctx));
    audit(ctx, {
      action: 'ai_connection.created',
      objectType: 'ai_connection',
      objectId: id,
      summary: `Connected ${v} for ${user.name}`,
    });
  })();
  return { key, connection: get(ctx, id) };
}

function get(ctx: Ctx, id: string): AiConnection {
  const row = ctx.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Connection', id);
  return fromRow(row);
}

/** A person's own connections; for whoever manages the team, everyone's. */
export function listAiConnections(ctx: Ctx, user: User): AiConnection[] {
  const all = can(user, 'manage_team');
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE ? = 1 OR a.user_id = ? ORDER BY a.revoked_at IS NOT NULL, a.id DESC`,
      )
      .all(all ? 1 : 0, user.id) as Row[]
  ).map(fromRow);
}

/** Stops a connection at once, even one that is running. */
export function stopAiConnection(ctx: Ctx, user: User, id: string): AiConnection {
  const c = get(ctx, id);
  if (c.userId !== user.id && !can(user, 'manage_team')) throw notFound('Connection', id);
  if (c.revokedAt === null) {
    ctx.db.transaction(() => {
      ctx.db
        .prepare('UPDATE ai_connections SET revoked_at = ? WHERE id = ?')
        .run(timestamp(ctx), id);
      audit(ctx, {
        action: 'ai_connection.stopped',
        objectType: 'ai_connection',
        objectId: id,
        summary: `Stopped ${c.name} for ${c.userName}`,
      });
    })();
  }
  return get(ctx, id);
}

/** Who a key belongs to now. Fails once it is stopped or the person can't sign in any more. */
export function userForAiKey(ctx: Ctx, key: string): User {
  const row = ctx.db
    .prepare(`${SELECT} WHERE a.key_hash = ? AND a.revoked_at IS NULL AND u.disabled_at IS NULL`)
    .get(sha256(key)) as Row | undefined;
  if (row === undefined) {
    throw new SamError(
      'UNAUTHORIZED',
      'SAM does not accept this key any more. In SAM, open Your sign-in, press “Connect an AI app” and put the new setup in place of the old one.',
    );
  }
  const now = ctx.now().getTime();
  // Once a minute is enough to show when it was last used.
  if (row.last_used_at === null || now - Date.parse(row.last_used_at) > 60_000) {
    ctx.db
      .prepare('UPDATE ai_connections SET last_used_at = ? WHERE id = ?')
      .run(timestamp(ctx), row.id);
  }
  return getUser(ctx, row.user_id);
}
