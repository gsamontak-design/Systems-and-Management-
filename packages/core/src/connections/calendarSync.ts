import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { cancelGathering, getGathering, updateGathering } from '../marketing/gatherings.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { cancelBooking, listBookingPages, rescheduleBooking } from '../service/booking.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import {
  calDavCalendar,
  googleCalendar,
  microsoftCalendar,
  type CalendarName,
  type OutEvent,
  type OutsideCalendar,
  type OutsidePlace,
  type SeenEvent,
} from './calendars.js';
import { CALENDAR_KEY, getOwnAccount } from './ownAccounts.js';
import type { OutsideDeps } from './outsideCall.js';
import { videoChoices, ZOOM_KEY } from './videoLinks.js';
import { zoomPlace } from './zoom.js';

/**
 * The business's own calendar, both ways: SAM's bookings and events are put in it and follow
 * every change, and what else is in it keeps those times busy. When a person moves or deletes
 * one of SAM's events there, nothing happens to the customer until somebody says so in SAM.
 */
const DETAILS = ['title', 'name', 'full'] as const;
export type CalendarDetails = (typeof DETAILS)[number];

const connectSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('caldav'),
      server: z
        .string()
        .trim()
        .max(500)
        .transform((s) => (/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`))
        .pipe(z.url({ protocol: /^https$/, error: 'type the address of the calendar server' })),
      user: z.string().trim().min(1, 'type the email address or user name').max(320),
      password: z.string().min(1, 'type the app password').max(1000),
    })
    .strict(),
  z.object({ kind: z.literal('own'), accountId: z.string().min(1) }).strict(),
]);

type Saved = (
  | { kind: 'caldav'; server: string; user: string; password: string }
  | { kind: 'google' | 'microsoft'; accountId: string; personal: boolean }
) & { calendarId: string; calendarName: string; details: CalendarDetails };

const read = (ctx: Ctx): Saved | null => {
  const saved = readSecret(ctx, CALENDAR_KEY);
  return saved === null ? null : (JSON.parse(saved) as Saved);
};
const zoneOf = (ctx: Ctx) => getSettings(ctx)?.timezone ?? 'UTC';

const open = (
  ctx: Ctx,
  c: Omit<Saved, 'calendarName' | 'details'> & Partial<Saved>,
  deps: OutsideDeps,
) => {
  const s = c as Saved;
  return s.kind === 'caldav'
    ? calDavCalendar(ctx, s, zoneOf(ctx), deps)
    : (s.kind === 'google' ? googleCalendar : microsoftCalendar)(ctx, s, zoneOf(ctx), deps);
};

/** What was typed or chosen, as it is kept, without a calendar yet. */
function connection(ctx: Ctx, input: unknown): Saved {
  const v = parseInput(connectSchema, input, 'calendar');
  const rest = { calendarId: '', calendarName: '', details: 'title' as const };
  if (v.kind === 'caldav') return { ...v, ...rest };
  const a = getOwnAccount(ctx, v.accountId);
  return { kind: a.provider, accountId: a.id, personal: a.personal, ...rest };
}

/** The calendars SAM could write to with this sign-in. */
export async function calendarChoices(
  ctx: Ctx,
  input: unknown,
  deps: OutsideDeps = {},
): Promise<CalendarName[]> {
  const list = await open(ctx, connection(ctx, input), deps).calendars();
  if (list.length === 0) {
    throw new SamError('CONFLICT', 'That account has no calendar SAM may write to');
  }
  return list;
}

export interface CalendarState {
  connected: boolean;
  kind: Saved['kind'] | null;
  name: string | null;
  account: string | null;
  details: CalendarDetails;
  /** When it was last read and written without a problem. */
  checkedAt: string | null;
  problem: string | null;
}
const STATE_KEY = 'calendar_state';
const TARGET_KEY = 'calendar_target';
const metaOf = (ctx: Ctx, key: string) =>
  (ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(key) ?? null) as
    string | null;
const setMeta = (ctx: Ctx, key: string, value: string) => {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, value);
};

export function calendarState(ctx: Ctx): CalendarState {
  const c = read(ctx);
  const s = JSON.parse(metaOf(ctx, STATE_KEY) ?? '{}') as {
    checkedAt?: string;
    problem?: string | null;
  };
  return {
    connected: c !== null,
    kind: c?.kind ?? null,
    name: c?.calendarName ?? null,
    account:
      c === null ? null : c.kind === 'caldav' ? c.user : getOwnAccount(ctx, c.accountId).email,
    details: c?.details ?? 'title',
    checkedAt: c === null ? null : (s.checkedAt ?? null),
    problem: c === null ? null : (s.problem ?? null),
  };
}

export async function saveCalendar(
  ctx: Ctx,
  input: unknown,
  choice: { calendarId: unknown; details: unknown },
  deps: OutsideDeps = {},
): Promise<CalendarState> {
  const c = connection(ctx, input);
  const details = parseInput(z.enum(DETAILS), choice.details ?? 'title', 'choice');
  // Asked again, so SAM only ever writes to a calendar that account really has.
  const calendar = (await open(ctx, c, deps).calendars()).find((x) => x.id === choice.calendarId);
  if (calendar === undefined) throw new SamError('NOT_FOUND', 'Choose one of the calendars');
  const saved: Saved = { ...c, calendarId: calendar.id, calendarName: calendar.name, details };
  const target = createHash('sha256')
    .update(
      `${saved.kind} ${saved.kind === 'caldav' ? saved.user : saved.accountId} ${calendar.id}`,
    )
    .digest('hex');
  ctx.db.transaction(() => {
    // In another calendar everything is written anew; in the same one SAM knows its events.
    if (metaOf(ctx, TARGET_KEY) !== target) {
      ctx.db.prepare("DELETE FROM outside_events WHERE place = 'calendar'").run();
    }
    setMeta(ctx, TARGET_KEY, target);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(STATE_KEY);
    saveSecret(ctx, CALENDAR_KEY, JSON.stringify(saved));
    dropLostVideo(ctx);
    audit(ctx, {
      action: 'calendar.connected',
      objectType: 'calendar',
      objectId: saved.kind,
      summary: `Connected the calendar “${calendar.name}”`,
    });
  })();
  return calendarState(ctx);
}

export function setCalendarDetails(ctx: Ctx, details: unknown): CalendarState {
  const c = read(ctx);
  if (c === null) throw new SamError('CONFLICT', 'Connect a calendar first');
  const v = parseInput(z.enum(DETAILS), details, 'choice');
  saveSecret(ctx, CALENDAR_KEY, JSON.stringify({ ...c, details: v }));
  return calendarState(ctx);
}

/** Pages can't promise a link that nothing makes any more. */
function dropLostVideo(ctx: Ctx): void {
  if (videoChoices(ctx).calendar === null) {
    ctx.db.prepare("UPDATE booking_pages SET video = NULL WHERE video = 'calendar'").run();
  }
}

/** Stops reading and writing. What SAM wrote there stays, and is known when it comes back. */
export function disconnectCalendar(ctx: Ctx): CalendarState {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(CALENDAR_KEY);
    ctx.db.prepare("DELETE FROM calendar_busy WHERE source = 'calendar'").run();
    ctx.db.prepare("UPDATE outside_events SET asks = NULL WHERE place = 'calendar'").run();
    dropLostVideo(ctx);
    audit(ctx, {
      action: 'calendar.disconnected',
      objectType: 'calendar',
      objectId: 'calendar',
      summary: 'Disconnected the calendar',
    });
  })();
  return calendarState(ctx);
}

/* ------------------------------------------------------------------ what should be there */

type Place = 'calendar' | 'zoom';
interface EventRow {
  id: string;
  place: Place;
  about: string;
  remote_id: string | null;
  uid: string | null;
  starts_at: string;
  ends_at: string;
  written: string | null;
  join_url: string | null;
  problem: string | null;
  asks: 'moved' | 'deleted' | null;
  asks_starts_at: string | null;
}
interface BookedRow {
  id: string;
  page_id: string | null;
  title: string;
  name: string;
  email: string;
  note: string | null;
  location: string | null;
  starts_at: string;
  ends_at: string;
  video: Place | null;
  video_url: string | null;
  capacity: number | null;
}
interface Wanted extends Omit<OutEvent, 'key'> {
  about: string;
  bookingIds: string[];
}

const aboutOf = (b: BookedRow) =>
  (b.capacity ?? 1) > 1 ? `class:${b.page_id ?? ''}:${b.starts_at}` : `booking:${b.id}`;
const rowsAt = (ctx: Ctx, place: Place) =>
  ctx.db
    .prepare('SELECT * FROM outside_events WHERE place = ? ORDER BY created_at, id')
    .all(place) as EventRow[];

/** Every booking, class and event that belongs in a place: all to come, and past ones there. */
function wanted(ctx: Ctx, place: Place, details: CalendarDetails): Map<string, Wanted> {
  const now = timestamp(ctx);
  const there = new Set(rowsAt(ctx, place).map((r) => r.about));
  const groups = new Map<string, BookedRow[]>();
  for (const b of ctx.db
    .prepare(
      `SELECT b.*, p.capacity FROM bookings b LEFT JOIN booking_pages p ON p.id = b.page_id
       WHERE b.status = 'confirmed' ORDER BY b.created_at, b.id`,
    )
    .all() as BookedRow[]) {
    if (place === 'zoom' && b.video !== 'zoom') continue;
    const about = aboutOf(b);
    if (b.ends_at > now || there.has(about)) groups.set(about, [...(groups.get(about) ?? []), b]);
  }
  const out = new Map<string, Wanted>();
  for (const [about, all] of groups) {
    const [b] = all;
    if (b === undefined) continue;
    const isClass = about.startsWith('class:');
    const names = details === 'title' ? '' : `: ${all.map((x) => x.name).join(', ')}`;
    const people = all.map((x) => [x.name, x.email, x.note].filter((t) => t !== null).join('\n'));
    const link = all.find((x) => x.video_url !== null)?.video_url ?? null;
    const video = b.video === 'calendar' && place === 'calendar';
    out.set(about, {
      about,
      bookingIds: all.map((x) => x.id),
      title: `${b.title}${isClass ? ` (${String(all.length)} booked)` : ''}${place === 'zoom' ? '' : names}`,
      notes:
        place === 'zoom'
          ? null
          : [
              ...(details === 'full' ? people : []),
              'From SAM. Move or delete it here, and SAM asks you before the customer hears of it.',
            ].join('\n\n'),
      place: video ? null : (link ?? b.location),
      start: b.starts_at,
      end: b.ends_at,
      video,
    });
  }
  if (place === 'zoom') return out;
  for (const g of ctx.db.prepare('SELECT * FROM gatherings WHERE cancelled_at IS NULL').all() as {
    id: string;
    name: string;
    starts_at: string;
    ends_at: string | null;
    place: string | null;
    online_url: string | null;
  }[]) {
    const about = `event:${g.id}`;
    const end = g.ends_at ?? new Date(Date.parse(g.starts_at) + 3_600_000).toISOString();
    if (end <= now && !there.has(about)) continue;
    out.set(about, {
      about,
      bookingIds: [],
      title: g.name,
      notes: 'From SAM. Move or delete it here, and SAM asks you first.',
      place: g.place ?? g.online_url,
      start: g.starts_at,
      end,
      video: false,
    });
  }
  return out;
}

const printOf = (w: Wanted) =>
  createHash('sha256')
    .update(JSON.stringify([w.title, w.notes, w.place, w.start, w.end, w.video]))
    .digest('hex');

/** Puts a link on the bookings; whoever was already told the time hears about a new link. */
function giveLink(ctx: Ctx, w: Wanted, url: string): void {
  const give = ctx.db.prepare(
    `UPDATE bookings SET video_url = @url, updated_at = @at,
       sequence = sequence + CASE WHEN notified_sequence >= sequence AND ends_at > @at THEN 1 ELSE 0 END
     WHERE id = @id AND video IS NOT NULL AND video_url IS NOT @url`,
  );
  for (const id of w.bookingIds) give.run({ url, id, at: timestamp(ctx) });
}

/* ------------------------------------------------------------------ keeping it so */

/** The most changes in one go; the rest follows a few minutes later. */
const MOST_CHANGES = 60;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** Makes a place hold exactly what is wanted. Throws the first problem after trying them all. */
async function bringInLine(
  ctx: Ctx,
  place: Place,
  at: OutsidePlace,
  want: Map<string, Wanted>,
): Promise<void> {
  const now = timestamp(ctx);
  const rows = new Map(rowsAt(ctx, place).map((r) => [r.about, r]));
  let left = MOST_CHANGES;
  let wrong: unknown = null;
  const fail = (id: string, error: unknown) => {
    wrong ??= error;
    ctx.db.prepare('UPDATE outside_events SET problem = ? WHERE id = ?').run(message(error), id);
  };
  for (const r of rows.values()) {
    if (want.has(r.about) || left <= 0) continue;
    left -= 1;
    try {
      if (r.remote_id !== null) await at.remove(r.remote_id);
      ctx.db.prepare('DELETE FROM outside_events WHERE id = ?').run(r.id);
    } catch (error) {
      fail(r.id, error);
    }
  }
  for (const w of want.values()) {
    const r = rows.get(w.about);
    if (r?.join_url != null) giveLink(ctx, w, r.join_url);
    const print = printOf(w);
    if (r?.written === print || left <= 0) continue;
    // A person's change there waits for an answer, unless SAM has moved it since.
    if (r != null && r.asks !== null && r.starts_at === w.start) continue;
    // What is over stays as it was, except a class someone was taken out of.
    if (w.end <= now && !w.about.startsWith('class:')) continue;
    left -= 1;
    const id = r?.id ?? ctx.newId();
    if (r === undefined) {
      ctx.db
        .prepare(
          `INSERT INTO outside_events (id, place, about, starts_at, ends_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, place, w.about, w.start, w.end, now, now);
    }
    try {
      const event: OutEvent = { ...w, key: id };
      const known = r?.remote_id ?? null;
      let made: SeenEvent | null = known === null ? null : await at.update(known, event);
      let key = id;
      if (made === null) {
        // One that was thrown away there can't come back under its old name.
        if (known !== null) {
          key = ctx.newId();
          ctx.db
            .prepare(
              'UPDATE outside_events SET id = ?, remote_id = NULL, join_url = NULL WHERE id = ?',
            )
            .run(key, id);
        }
        made = await at.create({ ...event, key }, r !== undefined && known === null);
      }
      const link = made.joinUrl ?? (known === made.id ? (r?.join_url ?? null) : null);
      ctx.db
        .prepare(
          `UPDATE outside_events SET remote_id = ?, uid = ?, starts_at = ?, ends_at = ?, written = ?,
             join_url = ?, problem = NULL, asks = NULL, asks_starts_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(made.id, made.uid, w.start, w.end, print, link, now, key);
      if (link !== null) giveLink(ctx, w, link);
    } catch (error) {
      fail(id, error);
    }
  }
  if (wrong !== null) throw wrong as Error;
}

/** Notes what a person did to SAM's own events, and which other times are busy. */
async function lookThere(
  ctx: Ctx,
  calendar: OutsideCalendar,
  want: Map<string, Wanted>,
): Promise<void> {
  const now = ctx.now().getTime();
  const days = Math.max(60, ...listBookingPages(ctx).map((p) => p.daysAhead)) + 1;
  const from = new Date(now - 86_400_000);
  const to = new Date(now + days * 86_400_000);
  const found = await calendar.list(from, to);
  const rows = rowsAt(ctx, 'calendar');
  const mine = new Set(rows.flatMap((r) => (r.remote_id === null ? [] : [r.remote_id])));
  // One whose answer got lost is SAM's too, though it is not known by its number yet.
  const uids = new Set(rows.flatMap((r) => [r.uid ?? '', `${r.id}@sam`]));
  ctx.db.transaction(() => {
    ctx.db.prepare("DELETE FROM calendar_busy WHERE source = 'calendar'").run();
    const add = ctx.db.prepare(
      "INSERT INTO calendar_busy (starts_at, ends_at, source) VALUES (?, ?, 'calendar')",
    );
    for (const e of found) {
      if (e.busy && !mine.has(e.id) && !uids.has(e.uid ?? '') && e.end > e.start) {
        add.run(e.start.toISOString(), e.end.toISOString());
      }
    }
  })();
  const byId = new Map(found.map((e) => [e.id, e]));
  const ask = ctx.db.prepare(
    'UPDATE outside_events SET asks = ?, asks_starts_at = ?, updated_at = ? WHERE id = ?',
  );
  for (const r of rows) {
    const w = want.get(r.about);
    // SAM's own news goes first: a booking just moved here is written over what is there.
    if (r.remote_id === null || r.written === null || w?.start !== r.starts_at) continue;
    const start = Date.parse(r.starts_at);
    if (start <= now) {
      if (r.asks !== null) ask.run(null, null, timestamp(ctx), r.id);
      continue;
    }
    if (start >= to.getTime()) continue;
    const e = byId.get(r.remote_id) ?? (await calendar.get(r.remote_id));
    const asks = e === null ? 'deleted' : e.start.getTime() !== start ? 'moved' : null;
    const at = asks === 'moved' ? (e?.start.toISOString() ?? null) : null;
    if (asks !== r.asks || at !== r.asks_starts_at) ask.run(asks, at, timestamp(ctx), r.id);
    if (e?.joinUrl != null && r.join_url === null) {
      ctx.db.prepare('UPDATE outside_events SET join_url = ? WHERE id = ?').run(e.joinUrl, r.id);
    }
  }
}

export const hasOutsidePlace = (ctx: Ctx) =>
  readSecret(ctx, CALENDAR_KEY) !== null || readSecret(ctx, ZOOM_KEY) !== null;

const running = new WeakMap<Ctx['db'], Promise<void>>();
/**
 * Reads the calendar and brings it, and Zoom, in line with SAM. Safe to run often; asked again
 * while it runs, it is the same run.
 */
export function syncOutside(ctx: Ctx, deps: OutsideDeps = {}): Promise<void> {
  const now =
    running.get(ctx.db) ??
    sync(ctx, deps).finally(() => {
      running.delete(ctx.db);
    });
  running.set(ctx.db, now);
  return now;
}

async function sync(ctx: Ctx, deps: OutsideDeps): Promise<void> {
  const problems: unknown[] = [];
  const zoom = zoomPlace(ctx, deps);
  // Zoom first: its links go into the calendar.
  if (zoom !== null) {
    await bringInLine(ctx, 'zoom', zoom, wanted(ctx, 'zoom', 'title')).catch((e: unknown) =>
      problems.push(e),
    );
  }
  const saved = read(ctx);
  if (saved !== null) {
    let problem: string | null = null;
    try {
      const calendar = open(ctx, saved, deps);
      const want = wanted(ctx, 'calendar', saved.details);
      await lookThere(ctx, calendar, want);
      await bringInLine(ctx, 'calendar', calendar, want);
    } catch (error) {
      problem = message(error);
      problems.push(error);
    }
    const before = calendarState(ctx).checkedAt;
    setMeta(
      ctx,
      STATE_KEY,
      JSON.stringify({ checkedAt: problem === null ? timestamp(ctx) : before, problem }),
    );
  }
  if (problems.length > 0) throw new SamError('CONFLICT', problems.map(message).join(' '));
}

/* ------------------------------------------------------------------ asking a person */

export interface CalendarAsk {
  id: string;
  /** What was changed in the calendar. */
  asks: 'moved' | 'deleted';
  title: string;
  /** Who booked; empty for an event of the business itself. */
  people: string[];
  startsAt: string;
  /** Where it was moved to, or null when it was deleted. */
  newStart: string | null;
}

export function calendarAsks(ctx: Ctx): CalendarAsk[] {
  const want = wanted(ctx, 'calendar', 'title');
  const nameOf = ctx.db.prepare('SELECT name FROM bookings WHERE id = ?').pluck();
  return rowsAt(ctx, 'calendar').flatMap((r) => {
    const w = want.get(r.about);
    return r.asks === null || w?.start !== r.starts_at || w.start <= timestamp(ctx)
      ? []
      : [
          {
            id: r.id,
            asks: r.asks,
            title: w.title,
            people: w.bookingIds.map((id) => String(nameOf.get(id))),
            startsAt: w.start,
            newStart: r.asks_starts_at,
          },
        ];
  });
}

/**
 * A person says what should happen. Yes: the booking moves or is cancelled, and the customer
 * hears of it. No: the event is put back in the calendar as it was.
 */
export function decideCalendarAsk(ctx: Ctx, id: string, accept: boolean): void {
  const ask = calendarAsks(ctx).find((a) => a.id === id);
  if (ask === undefined) {
    throw new SamError('CONFLICT', 'That is settled already. Look at the list again.');
  }
  ctx.db.transaction(() => {
    const r = ctx.db.prepare('SELECT * FROM outside_events WHERE id = ?').get(id) as EventRow;
    const w = wanted(ctx, 'calendar', 'title').get(r.about);
    const gathering = r.about.startsWith('event:') ? r.about.slice('event:'.length) : null;
    if (accept && ask.newStart !== null) {
      if (ask.newStart <= timestamp(ctx)) {
        throw new SamError('CONFLICT', 'It was moved to a time in the past. Put it back instead.');
      }
      if (gathering !== null) {
        const g = getGathering(ctx, gathering);
        const by = Date.parse(ask.newStart) - Date.parse(g.startsAt);
        updateGathering(ctx, gathering, {
          startsAt: ask.newStart,
          ...(g.endsAt === null
            ? {}
            : { endsAt: new Date(Date.parse(g.endsAt) + by).toISOString() }),
        });
      }
      for (const b of w?.bookingIds ?? []) {
        rescheduleBooking(ctx, b, ask.newStart, { by: 'team', agreed: true });
      }
      if (r.about.startsWith('class:')) {
        const about = `${r.about.slice(0, r.about.indexOf(':', 6))}:${ask.newStart}`;
        // With a class there already, they join that one, and this event goes away.
        ctx.db
          .prepare(
            `UPDATE outside_events SET about = @about WHERE about = @was AND NOT EXISTS
               (SELECT 1 FROM outside_events o WHERE o.place = outside_events.place AND o.about = @about)`,
          )
          .run({ about, was: r.about });
      }
    } else if (accept) {
      if (gathering !== null) cancelGathering(ctx, gathering);
      for (const b of w?.bookingIds ?? []) cancelBooking(ctx, b, { by: 'team' });
    }
    ctx.db
      .prepare(
        'UPDATE outside_events SET asks = NULL, asks_starts_at = NULL, written = NULL WHERE id = ?',
      )
      .run(id);
    audit(ctx, {
      action: accept ? 'calendar.change_accepted' : 'calendar.change_undone',
      objectType: 'calendar',
      objectId: r.about,
      summary: `${accept ? 'Accepted' : 'Undid'} a change made in the calendar: ${ask.title} ${ask.asks}`,
    });
  })();
}
