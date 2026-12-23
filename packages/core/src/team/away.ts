import { z } from 'zod';
import { hot, timestamp, type Ctx } from '../crm/context.js';
import { checkOwner } from '../crm/owners.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { getUser, requireTeamManager, type User } from './users.js';

/**
 * Out of office and time zones. While someone is away, new leads, tickets, tasks and
 * bookings that would go to them go to their stand-in (and on to that person's stand-in
 * when they are away too). What they already look after stays theirs.
 */
const day = z.iso.date();
const awaySchema = z
  .object({ from: day, until: day, standInId: z.string().min(1).nullable() })
  .strict()
  .refine((v) => v.from <= v.until, {
    error: 'the last day away must not be before the first',
    path: ['until'],
  });
export type AwayInput = z.input<typeof awaySchema>;

/** People change their own; for someone else it takes a team manager. */
function selfOrManager(ctx: Ctx, userId: string): User {
  if (ctx.actor?.kind !== 'user' || ctx.actor.id !== userId) requireTeamManager(ctx);
  return getUser(ctx, userId);
}

/** Sets the days (both included) someone is away and who covers for them; null: they are in. */
export function setAway(ctx: Ctx, userId: string, input: AwayInput | null): User {
  selfOrManager(ctx, userId);
  const v = input === null ? null : parseInput(awaySchema, input, 'time away');
  if (v?.standInId === userId) {
    throw new SamError('VALIDATION', 'Choose someone else to stand in');
  }
  checkOwner(ctx, v?.standInId);
  ctx.db
    .prepare(
      `UPDATE users SET away_from = ?, away_until = ?, stand_in_id = ?, updated_at = ? WHERE id = ?`,
    )
    .run(v?.from ?? null, v?.until ?? null, v?.standInId ?? null, timestamp(ctx), userId);
  return getUser(ctx, userId);
}

const zoneSchema = z
  .string()
  .max(64)
  .refine((timeZone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
      return true;
    } catch {
      return false;
    }
  }, 'choose a time zone from the list')
  .nullable();

/** The languages SAM's screens can be shown in (web/src/language.ts has their words). */
export const SCREEN_LANGUAGES = ['en', 'de', 'fr', 'es', 'hi', 'bn'] as const;

/** The language of someone's own screens; null is English. Records are never translated. */
export function setLanguage(ctx: Ctx, userId: string, language: string | null): User {
  selfOrManager(ctx, userId);
  const v = parseInput(z.enum(SCREEN_LANGUAGES).nullable(), language, 'language');
  ctx.db
    .prepare('UPDATE users SET language = ?, updated_at = ? WHERE id = ?')
    .run(v, timestamp(ctx), userId);
  return getUser(ctx, userId);
}

/** Someone's own time zone, for their screens and reminders; null follows the business. */
export function setTimeZone(ctx: Ctx, userId: string, timeZone: string | null): User {
  selfOrManager(ctx, userId);
  const v = parseInput(zoneSchema, timeZone, 'time zone');
  ctx.db
    .prepare('UPDATE users SET timezone = ?, updated_at = ? WHERE id = ?')
    .run(v, timestamp(ctx), userId);
  return getUser(ctx, userId);
}

interface Row {
  id: string;
  timezone: string | null;
  away_from: string | null;
  away_until: string | null;
  stand_in_id: string | null;
  disabled_at: string | null;
}
const find = (ctx: Ctx, id: string) =>
  hot(
    ctx,
    'SELECT id, timezone, away_from, away_until, stand_in_id, disabled_at FROM users WHERE id = ?',
  ).get(id) as Row | undefined;

/** The time zone someone works in: their own, or else the business's. */
export function zoneOf(ctx: Ctx, userId: string): string {
  return find(ctx, userId)?.timezone ?? getSettings(ctx)?.timezone ?? 'UTC';
}

function awayNow(ctx: Ctx, u: Row): boolean {
  if (u.away_from === null || u.away_until === null) return false;
  const w = wallTime(ctx.now(), zoneOf(ctx, u.id));
  const today = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  return u.away_from <= today && today <= u.away_until;
}

/** Whether someone is away today (where they are). */
export function isAway(ctx: Ctx, userId: string): boolean {
  const u = find(ctx, userId);
  return u !== undefined && awayNow(ctx, u);
}

/**
 * Who takes new work for this person now: themselves, or the first of their stand-ins who is
 * in. Null when nobody is (no stand-in, all away, or they cover for each other).
 */
export function whoCovers(ctx: Ctx, userId: string): string | null {
  const seen = new Set<string>();
  let id: string | null = userId;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const u = find(ctx, id);
    if (u === undefined) return null;
    if (u.disabled_at === null && !awayNow(ctx, u)) return id;
    id = u.stand_in_id;
  }
  return null;
}

/** The same for a ticket's assignee, who is kept by name; an unknown name stays as it is. */
export function whoCoversName(ctx: Ctx, name: string): string {
  const people = ctx.db
    .prepare('SELECT id FROM users WHERE disabled_at IS NULL AND lower(name) = lower(?)')
    .all(name) as { id: string }[];
  const [person] = people;
  if (person === undefined || people.length > 1) return name;
  const cover = whoCovers(ctx, person.id);
  return cover === null || cover === person.id ? name : getUser(ctx, cover).name;
}
