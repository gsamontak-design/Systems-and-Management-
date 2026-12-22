import type { Ctx } from '../crm/context.js';
import { wallTime, zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { validZone } from '../workflows/schedule.js';

/**
 * Sending an email at the hour of the day each person usually opens theirs. Hours are the
 * business's own, which works wherever the person lives: someone who reads at 7:00 in New
 * York always shows up at noon in London. Opens by programs are never counted, as they are
 * kept under other names (see inbound/robots.ts).
 */
export type HourSource = 'person' | 'everyone' | 'usual';

/** With less to go on than this, an hour would be chance. */
const PERSON_MIN = 3;
const EVERYONE_MIN = 30;
export const USUAL_HOUR = 10;
const DAY = 86_400_000;

/** The hour most reading happens around: the hours either side count half. */
export function busiestHour(hours: readonly number[]): number {
  const n = Array.from({ length: 24 }, () => 0);
  for (const h of hours) n[h] = (n[h] ?? 0) + 1;
  let best = 0;
  let most = -1;
  for (let h = 0; h < 24; h += 1) {
    const score = 2 * (n[h] ?? 0) + (n[(h + 23) % 24] ?? 0) + (n[(h + 1) % 24] ?? 0);
    if (score > most) {
      best = h;
      most = score;
    }
  }
  return best;
}

/** The hour each email of the last year was first opened or clicked. */
function readingHours(ctx: Ctx, zone: string, contactId?: string): number[] {
  const since = new Date(ctx.now().getTime() - 365 * DAY).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT min(occurred_at) AS at FROM events
       WHERE type IN ('email.opened', 'email.clicked') AND occurred_at >= @since
         ${contactId === undefined ? '' : 'AND contact_id = @contactId'}
       GROUP BY json_extract(properties, '$.messageId')`,
    )
    .all({ since, ...(contactId === undefined ? {} : { contactId }) }) as { at: string }[];
  return rows.map((r) => wallTime(new Date(r.at), zone).h);
}

const zoneOf = (ctx: Ctx) => validZone(getSettings(ctx)?.timezone);

/** For people SAM knows too little about: when everyone else reads, or 10:00. */
export function usualHour(ctx: Ctx): { hour: number; from: HourSource } {
  const hours = readingHours(ctx, zoneOf(ctx));
  return hours.length < EVERYONE_MIN
    ? { hour: USUAL_HOUR, from: 'usual' }
    : { hour: busiestHour(hours), from: 'everyone' };
}

export function bestHour(
  ctx: Ctx,
  contactId: string,
  usual: { hour: number; from: HourSource } = usualHour(ctx),
): { hour: number; from: HourSource } {
  const own = readingHours(ctx, zoneOf(ctx), contactId);
  return own.length < PERSON_MIN ? usual : { hour: busiestHour(own), from: 'person' };
}

/** The first moment from `after` on that falls in this hour of the business's day. */
export function nextInHour(ctx: Ctx, hour: number, after: Date): Date {
  const zone = zoneOf(ctx);
  const t = wallTime(after, zone);
  if (t.h === hour) return after;
  return zonedTime({ ...t, d: t.d + (t.h < hour ? 0 : 1), h: hour, mi: 0 }, zone);
}

/** How many people of a list would get theirs at an hour of their own. */
export function bestTimeSummary(
  ctx: Ctx,
  contactIds: readonly string[],
): { own: number; others: number; usual: { hour: number; from: HourSource } } {
  const usual = usualHour(ctx);
  const own = contactIds.filter((id) => bestHour(ctx, id, usual).from === 'person').length;
  return { own, others: contactIds.length - own, usual };
}
