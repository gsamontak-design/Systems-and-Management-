import { z } from 'zod';
import { askService } from '../ai/webLookup.js';
import type { Ctx } from '../crm/context.js';
import { getPlace } from '../crm/places.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import type { PublicFetchDeps } from '../security/publicFetch.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { getSettings } from '../settings/settings.js';
import { getWorkWeek } from '../team/workHours.js';
import { blockedBetween } from './blockedTimes.js';
import { DEFAULT_HOURS, minutesOf } from './booking.js';
import { wallTime, zonedTime } from './calendar.js';
import { listFieldJobs, planVisitOrder, worksThen, type FieldJob } from './fieldJobs.js';

/**
 * Real driving times between visits, from a map service with the owner's own key. Without a key
 * nothing goes out and SAM measures in straight lines. Only places go out, to about ten metres:
 * never a name, an address or what the visit is for.
 */
const MAP_KEY = 'app:geoapify';
const MATRIX = 'https://api.geoapify.com/v1/routematrix';
/** The service takes 1,000 pairs at once. */
const MOST_PLACES = 31;

export const hasMapKey = (ctx: Ctx): boolean => readSecret(ctx, MAP_KEY) !== null;

/** Keeps the owner's own key for the map service, or forgets it when empty. */
export function saveMapKey(ctx: Ctx, key: unknown): { hasKey: boolean } {
  const v = parseInput(
    z
      .string()
      .trim()
      .regex(/^([\w-]{20,100})?$/, 'must be the API key Geoapify shows'),
    key,
    'key',
  );
  if (v === '') ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(MAP_KEY);
  else saveSecret(ctx, MAP_KEY, v);
  return { hasKey: v !== '' };
}

interface Spot {
  lat: number;
  lng: number;
}
interface Drive {
  minutes: number;
  km: number;
}
const answer = z.object({
  sources_to_targets: z.array(
    z.array(z.object({ time: z.number().nullish(), distance: z.number().nullish() })),
  ),
});

/** What was asked since SAM opened; kept in memory only, so no list of places stays behind. */
const known = new WeakMap<Ctx['db'], Map<string, Drive | null>>();
const spotKey = (s: Spot) => `${s.lat.toFixed(4)},${s.lng.toFixed(4)}`;

/** Tells how long the drive is between any two of these places; null where no road goes. */
async function driveTimes(
  ctx: Ctx,
  spots: Spot[],
  deps: PublicFetchDeps,
): Promise<(from: Spot, to: Spot) => Drive | null> {
  const cache = known.get(ctx.db) ?? new Map<string, Drive | null>();
  known.set(ctx.db, cache);
  const keys = [...new Set(spots.map(spotKey))];
  const drive = (from: Spot, to: Spot) => {
    const [a, b] = [spotKey(from), spotKey(to)];
    return a === b ? { minutes: 0, km: 0 } : (cache.get(`${a} ${b}`) ?? null);
  };
  if (keys.every((a) => keys.every((b) => a === b || cache.has(`${a} ${b}`)))) return drive;
  if (keys.length > MOST_PLACES) {
    throw new SamError(
      'VALIDATION',
      `SAM asks for the drive between ${String(MOST_PLACES)} places at most. Choose one person.`,
    );
  }
  const url = new URL(MATRIX);
  url.searchParams.set('apiKey', readSecret(ctx, MAP_KEY) ?? '');
  const places = keys.map((k) => {
    const [lat, lng] = k.split(',').map(Number);
    return { location: [lng, lat] };
  });
  const read = answer.safeParse(
    await askService(url, {}, deps, {
      mode: 'drive',
      traffic: 'approximated',
      sources: places,
      targets: places,
    }).catch((error: unknown) => {
      // A page where data should be.
      if (error instanceof SyntaxError) return null;
      throw error;
    }),
  );
  if (!read.success)
    throw new SamError('CONFLICT', 'The map service sent an answer SAM can’t read');
  keys.forEach((a, i) => {
    keys.forEach((b, j) => {
      const r = read.data.sources_to_targets[i]?.[j];
      cache.set(
        `${a} ${b}`,
        r?.time == null
          ? null
          : { minutes: Math.ceil(r.time / 60), km: Math.round((r.distance ?? 0) / 100) / 10 },
      );
    });
  });
  return drive;
}

const clock = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export interface VisitDrive {
  id: string;
  /** From the same person's visit before it. */
  minutes: number;
  km: number;
  /** When they get there, when a time was agreed somewhere before it. */
  arrives: string | null;
  /** Minutes after the agreed time, or 0. */
  late: number;
}

/** The drives of one day, for each person in the order planned; null without a key. */
export async function visitDrives(
  ctx: Ctx,
  query: { day: string; userId?: string | null | undefined },
  deps: PublicFetchDeps = {},
): Promise<{ drives: VisitDrive[]; minutes: number; km: number } | null> {
  if (!hasMapKey(ctx)) return null;
  const jobs = listFieldJobs(ctx, query).filter((j) => j.status !== 'cancelled');
  const placed = jobs.flatMap((j) => j.place ?? []);
  const drives: VisitDrive[] = [];
  if (placed.length > 1) {
    const drive = await driveTimes(ctx, placed, deps);
    for (const userId of new Set(jobs.map((j) => j.userId))) {
      let before: Spot | null = null;
      let free: number | null = null;
      for (const j of jobs.filter((x) => x.userId === userId)) {
        const way: Drive | null =
          before === null || j.place === null ? null : drive(before, j.place);
        const at = j.atTime === null ? null : minutesOf(j.atTime);
        const there: number | null = free === null ? null : free + (way?.minutes ?? 0);
        if (way !== null) {
          const late = at === null || there === null ? 0 : Math.max(0, there - at);
          drives.push({
            id: j.id,
            ...way,
            arrives: there === null || there >= 1440 ? null : clock(there),
            late,
          });
        }
        const starts: number | null = at === null ? there : Math.max(at, there ?? 0);
        free = starts === null ? null : starts + j.minutes;
        before = j.place ?? before;
      }
    }
  }
  return {
    drives,
    minutes: drives.reduce((n, d) => n + d.minutes, 0),
    km: Math.round(drives.reduce((n, d) => n + d.km, 0) * 10) / 10,
  };
}

/** As planVisitOrder, by driving time when there is a key. */
export async function planVisitDrives(
  ctx: Ctx,
  ids: string[],
  jobs: FieldJob[],
  deps: PublicFetchDeps = {},
): Promise<ReturnType<typeof planVisitOrder>> {
  const placed = jobs.flatMap((j) => j.place ?? []);
  if (!hasMapKey(ctx) || placed.length < 2) return planVisitOrder(ctx, ids);
  const drive = await driveTimes(ctx, placed, deps);
  // Where no road goes, anything else comes first.
  return planVisitOrder(ctx, ids, (a, b) => drive(a, b)?.minutes ?? 10_000);
}

const timesSchema = z
  .object({
    day: z.iso.date(),
    userId: z.string().min(1),
    minutes: z.number().int().min(5).max(1440).default(60),
    contactId: z.string().min(1).nullish(),
    companyId: z.string().min(1).nullish(),
    /** The visit a time is looked for, when it is planned already. */
    exceptId: z.string().min(1).optional(),
  })
  .strict();

/**
 * The times on a day at which someone can be at a customer: they work then, have nothing else
 * at a set time, and can drive there from the visit before and on to the next one in time.
 */
export async function visitTimes(
  ctx: Ctx,
  input: z.input<typeof timesSchema>,
  deps: PublicFetchDeps = {},
): Promise<{ times: string[]; drives: boolean }> {
  const v = parseInput(timesSchema, input, 'visit');
  const to =
    (v.contactId == null ? null : getPlace(ctx, 'contact', v.contactId)) ??
    (v.companyId == null ? null : getPlace(ctx, 'company', v.companyId));
  const others = listFieldJobs(ctx, { day: v.day, userId: v.userId })
    .filter((j) => j.status === 'planned' && j.atTime !== null && j.id !== v.exceptId)
    .map((j) => ({
      ...j,
      from: minutesOf(j.atTime ?? ''),
      until: minutesOf(j.atTime ?? '') + j.minutes,
    }));
  const placed = others.flatMap((j) => j.place ?? []);
  const drives = to !== null && placed.length > 0 && hasMapKey(ctx);
  const drive = drives ? await driveTimes(ctx, [to, ...placed], deps) : () => null;
  const settings = getSettings(ctx);
  const zone = settings?.timezone ?? 'UTC';
  // Without hours of their own they work the business's.
  const hours = settings?.businessHours ?? DEFAULT_HOURS;
  const open =
    getWorkWeek(ctx, v.userId) !== null
      ? { from: 0, until: 1440 }
      : hours.days.includes(new Date(v.day).getUTCDay())
        ? {
            from: minutesOf(hours.start),
            until: hours.end === '24:00' ? 1440 : minutesOf(hours.end),
          }
        : { from: 0, until: 0 };
  const [y = 0, m = 0, d = 0] = v.day.split('-').map(Number);
  const moment = (minute: number) =>
    zonedTime({ y, m, d, h: Math.floor(minute / 60), mi: minute % 60 }, zone);
  const today = wallTime(ctx.now(), zone);
  const past = Date.UTC(y, m - 1, d) - Date.UTC(today.y, today.m - 1, today.d);
  const now = past < 0 ? 1440 : past > 0 ? 0 : today.h * 60 + today.mi;
  const booked = ctx.db
    .prepare(
      `SELECT starts_at, ends_at FROM bookings WHERE host_id = ? AND status = 'confirmed'
         AND starts_at < ? AND ends_at > ?
         AND id NOT IN (SELECT booking_id FROM field_jobs WHERE booking_id IS NOT NULL)`,
    )
    .all(v.userId, moment(1440).toISOString(), moment(0).toISOString()) as {
    starts_at: string;
    ends_at: string;
  }[];
  const times: string[] = [];
  for (let start = open.from; start + v.minutes <= open.until; start += 15) {
    const end = start + v.minutes;
    if (
      start < now ||
      !worksThen(ctx, v.userId, { day: v.day, atTime: clock(start), minutes: v.minutes })
    ) {
      continue;
    }
    const [from, until] = [moment(start), moment(end)];
    const free =
      others.every((o) => {
        const way = (a: Spot | null, b: Spot | null) =>
          a === null || b === null ? 0 : (drive(a, b)?.minutes ?? 0);
        return start >= o.until + way(o.place, to) || end + way(to, o.place) <= o.from;
      }) &&
      booked.every((b) => b.starts_at >= until.toISOString() || b.ends_at <= from.toISOString()) &&
      // Their own blocked time, or the whole business's.
      [v.userId, null].every((who) => blockedBetween(ctx, who, from, until).length === 0);
    if (free) times.push(clock(start));
  }
  return { times, drives };
}
