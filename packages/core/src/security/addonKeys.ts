import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { can, getUser, type User } from '../team/users.js';
import { randomToken, sha256 } from './secrets.js';

/**
 * Keys for the browser add-on. A key can do one thing: save a person, as the one who made it.
 * It belongs to the first add-on that uses it, so another add-on can't use a copied key.
 */
export interface AddonKey {
  id: string;
  userId: string;
  userName: string;
  /** What its person calls the browser. */
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const nameSchema = z.string().trim().min(1).max(100);
/** Chrome, Edge and Brave all give an add-on this kind of address. */
const ADDON_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

export function makeAddonKey(ctx: Ctx, user: User, name: string): { key: string } {
  const v = parseInput(nameSchema, name, 'name');
  const key = randomToken(32);
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO addon_keys (id, user_id, name, key_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, user.id, v, sha256(key), timestamp(ctx));
    audit(ctx, {
      action: 'addon_key.created',
      objectType: 'addon_key',
      objectId: id,
      summary: `Made a code for the browser add-on in ${v} for ${user.name}`,
    });
  })();
  return { key };
}

/** A person's own; for whoever manages the team, everyone's. */
export function listAddonKeys(ctx: Ctx, user: User): AddonKey[] {
  return ctx.db
    .prepare(
      `SELECT k.id, k.user_id AS userId, u.name AS userName, k.name, k.created_at AS createdAt,
         k.last_used_at AS lastUsedAt
       FROM addon_keys k JOIN users u ON u.id = k.user_id
       WHERE ? = 1 OR k.user_id = ? ORDER BY k.id DESC`,
    )
    .all(can(user, 'manage_team') ? 1 : 0, user.id) as AddonKey[];
}

/** The add-on in that browser can save nothing from now on. */
export function stopAddonKey(ctx: Ctx, user: User, id: string): void {
  const key = listAddonKeys(ctx, user).find((k) => k.id === id);
  if (key === undefined) throw notFound('Browser', id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM addon_keys WHERE id = ?').run(id);
    audit(ctx, {
      action: 'addon_key.stopped',
      objectType: 'addon_key',
      objectId: id,
      summary: `Stopped the browser add-on in ${key.name} for ${key.userName}`,
    });
  })();
}

/** Whom an add-on saves for. `origin` is what the browser says is asking; a page can't fake it. */
export function userForAddonKey(
  ctx: Ctx,
  key: string | undefined,
  origin: string | undefined,
): User {
  if (origin === undefined || !ADDON_ORIGIN.test(origin)) {
    throw new SamError('FORBIDDEN', 'Only the SAM browser add-on can do this');
  }
  const row = ctx.db
    .prepare(
      `SELECT k.id, k.user_id, k.origin FROM addon_keys k JOIN users u ON u.id = k.user_id
       WHERE k.key_hash = ? AND u.disabled_at IS NULL`,
    )
    .get(sha256(key ?? '')) as { id: string; user_id: string; origin: string | null } | undefined;
  if (row === undefined || (row.origin !== null && row.origin !== origin)) {
    throw new SamError(
      'UNAUTHORIZED',
      'SAM does not know this browser any more. In SAM, open Settings > Browser add-on and make a new code.',
    );
  }
  ctx.db
    .prepare('UPDATE addon_keys SET origin = ?, last_used_at = ? WHERE id = ?')
    .run(origin, timestamp(ctx), row.id);
  return getUser(ctx, row.user_id);
}
