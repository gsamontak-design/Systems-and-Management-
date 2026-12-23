import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from './context.js';
import { whoCovers } from '../team/away.js';
import { parseInput } from './validation.js';

/**
 * Who on the team looks after a contact, company or deal (its "owner"), and how new leads
 * are shared out: in turn among the people chosen, skipping anyone turned off.
 */

/** Checks an owner given in an input: a team member who can still sign in, or null for nobody. */
export function checkOwner(ctx: Ctx, ownerId: string | null | undefined): void {
  if (ownerId === undefined || ownerId === null) return;
  const row = ctx.db.prepare('SELECT disabled_at FROM users WHERE id = ?').get(ownerId) as
    { disabled_at: string | null } | undefined;
  if (row?.disabled_at !== null) {
    throw new SamError('VALIDATION', 'The owner must be someone on the team who can sign in', {
      details: { issues: [{ path: 'ownerId', message: 'not an active team member' }] },
    });
  }
}

export interface LeadRotation {
  /** The people new leads go to, in turn. Empty means new leads have no owner. */
  userIds: string[];
  /** Whose turn it is next, as a place in userIds. */
  next: number;
}

const KEY = 'lead_rotation';
const rotationSchema = z.object({ userIds: z.array(z.string().min(1)).max(100) }).strict();

export function getLeadRotation(ctx: Ctx): LeadRotation {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  if (row === undefined) return { userIds: [], next: 0 };
  return JSON.parse(row.value) as LeadRotation;
}

function store(ctx: Ctx, rotation: LeadRotation): void {
  ctx.db
    .prepare(
      `INSERT INTO workspace_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(KEY, JSON.stringify(rotation));
}

/** Chooses who new leads are shared out to. Everyone must be an active team member. */
export function saveLeadRotation(ctx: Ctx, input: { userIds: string[] }): LeadRotation {
  const v = parseInput(rotationSchema, input, 'lead sharing');
  const userIds = [...new Set(v.userIds)];
  for (const id of userIds) checkOwner(ctx, id);
  const rotation = { userIds, next: 0 };
  store(ctx, rotation);
  return rotation;
}

/**
 * The next owner for a new lead, moving the turn on; null when nobody is chosen or
 * everyone chosen has since been turned off.
 */
export function nextLeadOwner(ctx: Ctx): string | null {
  const rotation = getLeadRotation(ctx);
  const turn = nextInTurn(ctx, rotation.userIds, rotation.next);
  if (turn === null) return null;
  store(ctx, { userIds: rotation.userIds, next: turn.next });
  return turn.id;
}

/** Whether this is someone on the team whose login still works. */
export function canSignIn(ctx: Ctx, id: string): boolean {
  return (
    ctx.db.prepare('SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL').get(id) !== undefined
  );
}

/**
 * Whose turn it is among `userIds`, starting at place `start` and skipping anyone turned
 * off, with the place to start from next time; null when nobody is active. Someone away is
 * covered by their stand-in, or passed over when they have none (unless everyone is away).
 */
export function nextInTurn(
  ctx: Ctx,
  userIds: string[],
  start: number,
): { id: string; next: number } | null {
  const n = userIds.length;
  for (let i = 0; i < n; i += 1) {
    const at = (start + i) % n;
    const id = userIds[at];
    const active = id === undefined || !canSignIn(ctx, id) ? null : whoCovers(ctx, id);
    if (active !== null) return { id: active, next: (at + 1) % n };
  }
  for (let i = 0; i < n; i += 1) {
    const at = (start + i) % n;
    const id = userIds[at];
    if (id !== undefined && canSignIn(ctx, id)) return { id, next: (at + 1) % n };
  }
  return null;
}

/** An active team member by name or email (any case), or a clear error saying nobody fits. */
export function findTeamMember(ctx: Ctx, nameOrEmail: string): { id: string; name: string } {
  const who = nameOrEmail.trim().toLowerCase();
  const rows = ctx.db
    .prepare(
      `SELECT id, name FROM users WHERE disabled_at IS NULL
         AND (lower(name) = ? OR lower(email) = ? OR lower(name) LIKE ? ESCAPE '\\')
       ORDER BY lower(name) = ? DESC, id`,
    )
    .all(who, who, `${who.replace(/[\\%_]/g, (m) => `\\${m}`)} %`, who) as {
    id: string;
    name: string;
  }[];
  const exact = rows.filter((r) => r.name.toLowerCase() === who);
  const found = exact.length > 0 ? exact : rows;
  if (found.length === 1 && found[0] !== undefined) return found[0];
  throw new SamError(
    'VALIDATION',
    found.length === 0
      ? `Nobody on the team is called "${nameOrEmail}"`
      : `More than one person on the team is called "${nameOrEmail}"; use their full name or email`,
  );
}
