import { timestamp, type Ctx } from '../crm/context.js';
import { recordEvent } from '../events/events.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * SAM only works while the computer does. Each minute SAM notes that it runs, so it can say when
 * the computer slept (or SAM was closed), and each morning it checks that everything ran.
 */
export interface Gap {
  from: string;
  to: string;
  /** Emails and texts that left in the first half hour after it: they waited for SAM. */
  sentAfter: number;
}
export interface MorningCheck {
  at: string;
  problems: string[];
}

const LAST = 'awake_last';
const GAPS = 'awake_gaps';
const CHECK = 'morning_check';
/** A shorter pause is only a slow minute or a restart. */
const GAP_MS = 10 * 60_000;
const DAY = 86_400_000;
const CHECK_HOUR = 7;

type Pause = Pick<Gap, 'from' | 'to'>;
const pauses = (ctx: Ctx) => (readMeta(ctx, GAPS) ?? []) as Pause[];

export function noteAwake(ctx: Ctx): void {
  const now = timestamp(ctx);
  const last = readMeta(ctx, LAST) as string | null;
  if (last !== null && Date.parse(now) - Date.parse(last) > GAP_MS) {
    writeMeta(ctx, GAPS, [{ from: last, to: now }, ...pauses(ctx)].slice(0, 20));
  }
  writeMeta(ctx, LAST, now);
}

/** When SAM did not run, latest first. */
export function awakeGaps(ctx: Ctx): Gap[] {
  const sent = ctx.db
    .prepare(
      `SELECT count(*) FROM messages WHERE status NOT IN ('failed', 'suppressed') AND created_at >= ? AND created_at < ?`,
    )
    .pluck();
  return pauses(ctx).map((p) => ({
    ...p,
    sentAfter: sent.get(p.to, new Date(Date.parse(p.to) + 30 * 60_000).toISOString()) as number,
  }));
}

export const lastMorningCheck = (ctx: Ctx) => readMeta(ctx, CHECK) as MorningCheck | null;

/** Once a day, from 7 in the morning. `jobs` are the kinds of background work that failed last. */
export function morningCheck(ctx: Ctx, jobs: string[]): MorningCheck | null {
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const now = wallTime(ctx.now(), zone);
  const before = lastMorningCheck(ctx);
  const done = before === null ? null : wallTime(new Date(before.at), zone);
  if (now.h < CHECK_HOUR || (done?.y === now.y && done.m === now.m && done.d === now.d)) {
    return null;
  }
  const since = new Date(ctx.now().getTime() - DAY).toISOString();
  const failed = ctx.db
    .prepare("SELECT count(*) FROM messages WHERE status = 'failed' AND created_at > ?")
    .pluck()
    .get(since) as number;
  const slept = pauses(ctx)
    .filter((p) => p.to > since)
    .reduce((n, p) => n + Date.parse(p.to) - Math.max(Date.parse(p.from), Date.parse(since)), 0);
  const problems = [
    ...(slept === 0
      ? []
      : [`SAM did not run for ${String(Math.round(slept / 360_000) / 10)} hours in the last day`]),
    ...(failed === 0 ? [] : [`${String(failed)} emails or texts did not go out`]),
    ...jobs.map((j) => `This did not work: ${j}`),
  ];
  const check = { at: timestamp(ctx), problems };
  writeMeta(ctx, CHECK, check);
  if (problems.length > 0) {
    recordEvent(ctx, {
      type: 'morning.check',
      anonymousId: 'system',
      source: 'system',
      properties: { says: problems.join('. ') },
    });
  }
  return check;
}
