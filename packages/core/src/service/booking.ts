import { z } from 'zod';
import { giveVisitBack, leftWords, paidFrom, takeVisit } from '../revenue/prepaid.js';
import { blockedBetween } from './blockedTimes.js';
import {
  addedLengths,
  addedMinutes,
  chosenAddOns,
  getBookingMore,
  type AddOn,
} from './bookingMore.js';
import { SamError, isSamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { updateContact } from '../crm/contacts.js';
import { hot, timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { sendBlocker } from '../channels/consent.js';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { recordEvent } from '../events/events.js';
import { contactForEmail } from '../inbound/inbound.js';
import { getRelayConnection } from '../relay/relay.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { periodDate } from '../revenue/recurring.js';
import { defaultCurrency, formatMoney, toCents } from '../revenue/money.js';
import { endPayments, expectPayment, payPage } from '../revenue/expectPayment.js';
import { findForm, getForm, submitForm } from '../forms/forms.js';
import { signTrackingToken, verifyTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';
import { whoCovers } from '../team/away.js';
import { listUsers } from '../team/users.js';
import { getPhoto, worksBetween } from '../team/workHours.js';
import { openPublic } from '../workflows/webRequest.js';
import { busyTimes, invitation, wallTime, zonedTime, type BusyBlock } from './calendar.js';
import { pageResources, resourceRoom } from './bookingResources.js';
import { needVideo } from '../connections/videoLinks.js';
import { closedDates, type BusinessHours } from './hours.js';
import { slugify } from './knowledge.js';
import { bookingReference, withdrawUrl } from './withdrawButton.js';

/**
 * Booking links: a page where customers pick a free time with the business ("book a call"),
 * like Calendly or HubSpot meetings. Free times come from the page's hours, minus the
 * business's own calendars (read from their private calendar links) and other bookings.
 * The page lives on the relay, so customers can book while this computer is off; the
 * booking arrives here and the customer gets a calendar invitation by email.
 */
export interface BookingPage {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  durationMinutes: number;
  /** Free time kept before and after each booking. */
  bufferMinutes: number;
  /** How soon a booking can start, e.g. 240 = not within the next 4 hours. */
  noticeMinutes: number;
  /** How far ahead customers can book. */
  daysAhead: number;
  /** Most bookings it takes in one day; null for no limit. */
  dailyLimit: number | null;
  /** People who can book the same time: more than 1 makes it a class. */
  capacity: number;
  /** How long before the time people are reminded; null sends no reminder. */
  remindMinutes: number | null;
  remindBy: 'email' | 'text' | 'both';
  /** When bookings can happen; null uses the business hours. */
  availability: BusinessHours | null;
  location: string | null;
  /** A new video link for each booking: from the connected calendar, or from Zoom. */
  video: 'calendar' | 'zoom' | null;
  active: boolean;
  /** Team members who take its bookings, in turn; empty means the business as a whole. */
  hostIds: string[];
  /** The customer picks who of them they book; otherwise they take turns. */
  chooseHost: boolean;
  /** The form whose questions are asked on the page. */
  formId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Booking {
  id: string;
  pageId: string | null;
  title: string;
  contactId: string | null;
  name: string;
  email: string;
  note: string | null;
  /** Where it is; its video link once there is one. */
  location: string | null;
  /** It gets a video link of its own from here. */
  video: BookingPage['video'];
  videoUrl: string | null;
  startsAt: string;
  endsAt: string;
  status: 'confirmed' | 'cancelled';
  /** The team member taking it, when its page shares bookings out. */
  hostId: string | null;
  /** Booked on the relay at a time that turned out to clash with the business's calendar. */
  clash: boolean;
  /** Why the last invitation email failed, if it did. */
  notifyError: string | null;
  /** Why the reminder could not be sent, if it could not. */
  remindError: string | null;
  /** What they answered on the page, by question. */
  answers: Record<string, string>;
  /** Bookings made together, every week or month, have the same one. */
  seriesId: string | null;
  /** Services added to it. */
  addOns: AddOn[];
  /** When someone said that the customer did not come. */
  noShowAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

interface PageRow {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  duration_minutes: number;
  buffer_minutes: number;
  notice_minutes: number;
  days_ahead: number;
  availability: string | null;
  location: string | null;
  video: BookingPage['video'];
  active: number;
  host_ids: string | null;
  choose_host: number;
  form_id: string | null;
  daily_limit: number | null;
  capacity: number;
  remind_minutes: number | null;
  remind_by: BookingPage['remindBy'];
  created_at: string;
  updated_at: string;
}

interface BookingRow {
  id: string;
  page_id: string | null;
  title: string;
  contact_id: string | null;
  name: string;
  email: string;
  note: string | null;
  location: string | null;
  video: BookingPage['video'];
  video_url: string | null;
  starts_at: string;
  ends_at: string;
  buffer_minutes: number;
  status: Booking['status'];
  clash: number;
  host_id: string | null;
  sequence: number;
  notified_sequence: number;
  notify_error: string | null;
  remind_error: string | null;
  answers: string | null;
  series_id: string | null;
  add_ons: string | null;
  no_show_at: string | null;
  cancelled_at: string | null;
  created_at: string;
}

const pageFromRow = (r: PageRow): BookingPage => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  description: r.description,
  durationMinutes: r.duration_minutes,
  bufferMinutes: r.buffer_minutes,
  noticeMinutes: r.notice_minutes,
  daysAhead: r.days_ahead,
  dailyLimit: r.daily_limit,
  capacity: r.capacity,
  remindMinutes: r.remind_minutes,
  remindBy: r.remind_by,
  availability: r.availability === null ? null : (JSON.parse(r.availability) as BusinessHours),
  location: r.location,
  video: r.video,
  active: r.active === 1,
  hostIds: r.host_ids === null ? [] : (JSON.parse(r.host_ids) as string[]),
  chooseHost: r.choose_host === 1,
  formId: r.form_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const bookingFromRow = (r: BookingRow): Booking => ({
  id: r.id,
  pageId: r.page_id,
  title: r.title,
  contactId: r.contact_id,
  name: r.name,
  email: r.email,
  note: r.note,
  location: r.video_url ?? r.location,
  video: r.video,
  videoUrl: r.video_url,
  startsAt: r.starts_at,
  endsAt: r.ends_at,
  status: r.status,
  hostId: r.host_id,
  clash: r.clash === 1,
  notifyError: r.notify_error,
  remindError: r.remind_error,
  answers: JSON.parse(r.answers ?? '{}') as Record<string, string>,
  seriesId: r.series_id,
  addOns: JSON.parse(r.add_ons ?? '[]') as AddOn[],
  noShowAt: r.no_show_at,
  cancelledAt: r.cancelled_at,
  createdAt: r.created_at,
});

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const hoursSchema = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: z.string().regex(TIME),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/),
  })
  .strict()
  .refine((h) => h.start < h.end, 'the hours must end after they start');

const pageSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    slug: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'use lower-case letters, numbers and dashes')
      .max(60)
      .optional(),
    description: z.string().trim().min(1).max(2000).nullable().optional(),
    durationMinutes: z.number().int().min(5).max(480),
    bufferMinutes: z.number().int().min(0).max(240).optional(),
    noticeMinutes: z
      .number()
      .int()
      .min(0)
      .max(60 * 24 * 30)
      .optional(),
    daysAhead: z.number().int().min(1).max(365).optional(),
    availability: hoursSchema.nullable().optional(),
    location: z.string().trim().min(1).max(500).nullable().optional(),
    video: z.enum(['calendar', 'zoom']).nullable().optional(),
    /** Team members who take its bookings, shared out in turn. */
    hostIds: z.array(z.string().min(1)).max(20).optional(),
    chooseHost: z.boolean().optional(),
    formId: z.string().min(1).nullable().optional(),
    dailyLimit: z.number().int().min(1).max(500).nullable().optional(),
    capacity: z.number().int().min(1).max(500).optional(),
    remindMinutes: z.number().int().min(15).max(20_160).nullable().optional(),
    remindBy: z.enum(['email', 'text', 'both']).optional(),
  })
  .strict();
export type BookingPageInput = z.input<typeof pageSchema>;

export const DEFAULT_HOURS: BusinessHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

export function getBookingPage(ctx: Ctx, idOrSlug: string): BookingPage {
  const row = ctx.db
    .prepare('SELECT * FROM booking_pages WHERE id = ? OR slug = ?')
    .get(idOrSlug, idOrSlug) as PageRow | undefined;
  if (row === undefined) throw notFound('Booking page', idOrSlug);
  return pageFromRow(row);
}

export function listBookingPages(ctx: Ctx): BookingPage[] {
  return (ctx.db.prepare('SELECT * FROM booking_pages ORDER BY title').all() as PageRow[]).map(
    pageFromRow,
  );
}

/** Checks the hosts are people on the team who can sign in; stored without repeats. */
function hostsJson(ctx: Ctx, ids: string[] | undefined): string | null {
  if (ids === undefined || ids.length === 0) return null;
  const team = new Map(listUsers(ctx).map((u) => [u.id, u]));
  for (const id of ids) {
    if (team.get(id)?.disabledAt !== null) {
      throw new SamError(
        'VALIDATION',
        'Bookings can only go to people on the team who can sign in',
      );
    }
  }
  return JSON.stringify([...new Set(ids)]);
}

/** Someone picked by name needs a time to themselves, and questions a plain form. */
function checkPage(
  ctx: Ctx,
  p: Pick<BookingPage, 'chooseHost' | 'hostIds' | 'capacity' | 'formId'>,
) {
  if (p.chooseHost && p.hostIds.length === 0) {
    throw new SamError('VALIDATION', 'Choose who can be booked on this page first');
  }
  if (p.chooseHost && p.capacity > 1) {
    throw new SamError('VALIDATION', 'In a class, customers can not choose who they book');
  }
  if (p.formId === null) return;
  const form = getForm(ctx, p.formId);
  if (form.fields.some((f) => f.type === 'file' || f.showIf !== undefined)) {
    throw new SamError(
      'VALIDATION',
      'Questions on a booking page can not ask for a file or depend on another answer. Choose a simpler form.',
    );
  }
}

/** The questions a booking page asks: those of its form, without who the customer is. */
function pageQuestions(ctx: Ctx, page: BookingPage) {
  const form = page.formId === null ? null : findForm(ctx, page.formId);
  return form?.archivedAt !== null
    ? []
    : form.fields.filter((f) => !['email', 'firstName', 'lastName'].includes(f.saveTo ?? ''));
}

/** The next host in turn: the one after whoever took the page's last booking. */
function nextHost(ctx: Ctx, page: BookingPage, start: Date, end: Date): string | null {
  const active = new Set(
    listUsers(ctx)
      .filter((u) => u.disabledAt === null)
      .map((u) => u.id),
  );
  const working = page.hostIds.filter((id) => active.has(id));
  // Someone away is covered by their stand-in; with nobody in at all, it stays with the hosts.
  const covering = working.map((id) => whoCovers(ctx, id, start)).filter((id) => id !== null);
  const open = covering.length === 0 ? working : [...new Set(covering)];
  const free = open.filter((id) => hostFree(ctx, page, id, start, end));
  const hosts = free.length === 0 ? open : free;
  if (hosts.length === 0) return null;
  const last = ctx.db
    .prepare(
      'SELECT host_id FROM bookings WHERE page_id = ? AND host_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(page.id) as { host_id: string } | undefined;
  const at = last === undefined ? -1 : hosts.indexOf(last.host_id);
  return hosts[(at + 1) % hosts.length] ?? null;
}

function slugTaken(ctx: Ctx, slug: string, selfId: string | null): boolean {
  const row = ctx.db.prepare('SELECT id FROM booking_pages WHERE slug = ?').get(slug) as
    { id: string } | undefined;
  return row !== undefined && row.id !== selfId;
}

export function createBookingPage(ctx: Ctx, input: BookingPageInput): BookingPage {
  const v = parseInput(pageSchema, input, 'booking page');
  needVideo(ctx, v.video);
  checkPage(ctx, {
    chooseHost: v.chooseHost ?? false,
    hostIds: v.hostIds ?? [],
    capacity: v.capacity ?? 1,
    formId: v.formId ?? null,
  });
  let slug = v.slug ?? slugify(v.title).slice(0, 50).replace(/-+$/, '');
  if (v.slug !== undefined && slugTaken(ctx, slug, null)) {
    throw new SamError('CONFLICT', `A booking page already uses the address "${slug}"`);
  }
  for (let n = 2; slugTaken(ctx, slug, null); n++)
    slug = `${slugify(v.title).slice(0, 50)}-${String(n)}`;
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO booking_pages (id, slug, title, description, duration_minutes, buffer_minutes,
         notice_minutes, days_ahead, availability, location, active, host_ids,
         daily_limit, capacity, remind_minutes, remind_by, video, choose_host, form_id,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      slug,
      v.title,
      v.description ?? null,
      v.durationMinutes,
      v.bufferMinutes ?? 0,
      v.noticeMinutes ?? 240,
      v.daysAhead ?? 30,
      v.availability == null ? null : JSON.stringify(v.availability),
      v.location ?? null,
      hostsJson(ctx, v.hostIds),
      v.dailyLimit ?? null,
      v.capacity ?? 1,
      v.remindMinutes ?? null,
      v.remindBy ?? 'email',
      v.video ?? null,
      v.chooseHost === true ? 1 : 0,
      v.formId ?? null,
      now,
      now,
    );
  return getBookingPage(ctx, id);
}

export function updateBookingPage(
  ctx: Ctx,
  id: string,
  patch: Partial<BookingPageInput> & { active?: boolean },
): BookingPage {
  const { active, ...rest } = patch;
  if (active !== undefined && typeof active !== 'boolean') {
    throw new SamError('VALIDATION', 'active must be true or false');
  }
  const v = parseInput(pageSchema.partial(), rest, 'booking page change');
  const p = getBookingPage(ctx, id);
  if (v.video !== p.video) needVideo(ctx, v.video);
  if (v.slug !== undefined && slugTaken(ctx, v.slug, p.id)) {
    throw new SamError('CONFLICT', `A booking page already uses the address "${v.slug}"`);
  }
  const chooseHost = v.chooseHost ?? p.chooseHost;
  const formId = v.formId === undefined ? p.formId : v.formId;
  checkPage(ctx, {
    chooseHost,
    formId,
    hostIds: v.hostIds ?? p.hostIds,
    capacity: v.capacity ?? p.capacity,
  });
  const availability = v.availability === undefined ? p.availability : v.availability;
  ctx.db
    .prepare(
      `UPDATE booking_pages SET slug = ?, title = ?, description = ?, duration_minutes = ?, buffer_minutes = ?,
         notice_minutes = ?, days_ahead = ?, availability = ?, location = ?, active = ?, host_ids = ?,
         daily_limit = ?, capacity = ?, remind_minutes = ?, remind_by = ?, video = ?,
         choose_host = ?, form_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      v.slug ?? p.slug,
      v.title ?? p.title,
      v.description === undefined ? p.description : v.description,
      v.durationMinutes ?? p.durationMinutes,
      v.bufferMinutes ?? p.bufferMinutes,
      v.noticeMinutes ?? p.noticeMinutes,
      v.daysAhead ?? p.daysAhead,
      availability === null ? null : JSON.stringify(availability),
      v.location === undefined ? p.location : v.location,
      (active ?? p.active) ? 1 : 0,
      v.hostIds === undefined ? hostsJson(ctx, p.hostIds) : hostsJson(ctx, v.hostIds),
      v.dailyLimit === undefined ? p.dailyLimit : v.dailyLimit,
      v.capacity ?? p.capacity,
      v.remindMinutes === undefined ? p.remindMinutes : v.remindMinutes,
      v.remindBy ?? p.remindBy,
      v.video === undefined ? p.video : v.video,
      chooseHost ? 1 : 0,
      formId,
      timestamp(ctx),
      p.id,
    );
  return getBookingPage(ctx, p.id);
}

/** Deletes a booking page. Its bookings stay. */
export function deleteBookingPage(ctx: Ctx, id: string): void {
  const p = getBookingPage(ctx, id);
  ctx.db.prepare('DELETE FROM booking_pages WHERE id = ?').run(p.id);
}

/* ------------------------------------------------------------------ busy calendars */

const FEEDS_KEY = 'calendar_feeds';
const feedsSchema = z
  .array(
    z
      .string()
      .trim()
      .transform((u) => u.replace(/^webcal:\/\//i, 'https://'))
      .pipe(z.url({ protocol: /^https$/ })),
  )
  .max(10);

/**
 * Saves the private calendar links (the "secret address in iCal format" from Google
 * Calendar, the ICS link from Outlook, or a public iCloud calendar link). Times busy in
 * these calendars are never offered for booking.
 */
export function saveCalendarFeeds(ctx: Ctx, urls: string[]): string[] {
  const clean = parseInput(feedsSchema, urls, 'calendar links');
  saveSecret(ctx, FEEDS_KEY, JSON.stringify(clean));
  return clean;
}

export function getCalendarFeeds(ctx: Ctx): string[] {
  const saved = readSecret(ctx, FEEDS_KEY);
  return saved === null ? [] : (JSON.parse(saved) as string[]);
}

const MAX_FEED_BYTES = 10 * 1024 * 1024;
const SYNC_DAYS = 400;

/**
 * Reads every calendar link and saves its busy times for the coming year. A calendar that
 * can't be read keeps its last busy times, so a hiccup never opens up busy time.
 */
export async function syncBusyTimes(
  ctx: Ctx,
  /** Replaces the network (tests). Left out: only public addresses, redirects checked too. */
  fetchImpl?: typeof fetch,
): Promise<{ busy: number; failed: { url: string; reason: string }[] }> {
  const feeds = getCalendarFeeds(ctx);
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const from = new Date(ctx.now().getTime() - 86_400_000);
  const to = new Date(ctx.now().getTime() + SYNC_DAYS * 86_400_000);
  const blocks: BusyBlock[] = [];
  // What SAM itself put in a calendar is a booking already.
  const own = new Set(
    ctx.db
      .prepare('SELECT uid FROM outside_events WHERE uid IS NOT NULL')
      .pluck()
      .all() as string[],
  );
  const failed: { url: string; reason: string }[] = [];
  // Only the host is shown in errors: the rest of a private calendar link is a secret.
  const host = (u: string) => new URL(u).host;
  for (const url of feeds) {
    try {
      const res =
        fetchImpl === undefined
          ? (await openPublic(new URL(url), 'text/calendar', {}, 30_000)).res
          : await fetchImpl(url, {
              headers: { Accept: 'text/calendar' },
              signal: AbortSignal.timeout(30_000),
            });
      if (!res.ok) throw new Error(`the calendar answered ${String(res.status)}`);
      const text = await res.text();
      if (text.length > MAX_FEED_BYTES) throw new Error('the calendar is too big');
      if (!text.includes('BEGIN:VCALENDAR')) throw new Error('this is not a calendar link');
      blocks.push(...busyTimes(text, from, to, zone, own));
    } catch (error) {
      failed.push({
        url: host(url),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (failed.length > 0 && failed.length === feeds.length) {
    return { busy: countBusy(ctx), failed };
  }
  ctx.db.transaction(() => {
    ctx.db.prepare("DELETE FROM calendar_busy WHERE source = 'link'").run();
    const insert = ctx.db.prepare('INSERT INTO calendar_busy (starts_at, ends_at) VALUES (?, ?)');
    for (const b of blocks) insert.run(b.start.toISOString(), b.end.toISOString());
  })();
  return { busy: blocks.length, failed };
}

const countBusy = (ctx: Ctx) =>
  (ctx.db.prepare('SELECT count(*) AS n FROM calendar_busy').get() as { n: number }).n;

/* ------------------------------------------------------------------ free times */

export interface Slot {
  start: string;
  end: string;
  /** Places still free, for a class. */
  left?: number;
  /** Who is free then, on a page where the customer chooses. */
  hosts?: string[];
}

export const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** A busy time; a booking also says which page and time it has a place in. */
type Busy = BusyBlock & { place?: string; pageId?: string | null; hostId?: string | null };
const placeOf = (pageId: string | null, start: string) => `${pageId ?? ''} ${start}`;

function busyBetween(ctx: Ctx, from: Date, to: Date, exceptBookingId: string | null): Busy[] {
  const calendar = ctx.db
    .prepare('SELECT starts_at, ends_at FROM calendar_busy WHERE starts_at < ? AND ends_at > ?')
    .all(to.toISOString(), from.toISOString()) as { starts_at: string; ends_at: string }[];
  // Bookings keep their own buffer free too.
  const booked = ctx.db
    .prepare(
      `SELECT page_id, host_id, starts_at, ends_at, buffer_minutes FROM bookings
       WHERE status = 'confirmed' AND id != ? AND starts_at < ? AND ends_at > ?`,
    )
    .all(
      exceptBookingId ?? '',
      new Date(to.getTime() + 240 * 60_000).toISOString(),
      new Date(from.getTime() - 240 * 60_000).toISOString(),
    ) as {
    page_id: string | null;
    host_id: string | null;
    starts_at: string;
    ends_at: string;
    buffer_minutes: number;
  }[];
  return [
    ...calendar.map((r) => ({ start: new Date(r.starts_at), end: new Date(r.ends_at) })),
    ...blockedBetween(ctx, null, from, to).map((r) => ({
      start: new Date(r.start),
      end: new Date(r.end),
    })),
    ...booked.map((r) => ({
      start: new Date(Date.parse(r.starts_at) - r.buffer_minutes * 60_000),
      end: new Date(Date.parse(r.ends_at) + r.buffer_minutes * 60_000),
      place: placeOf(r.page_id, r.starts_at),
      pageId: r.page_id,
      hostId: r.host_id,
    })),
  ];
}

/**
 * Whether one person can take a time: they work then and have no visit at an agreed time. On a
 * page where people are chosen, their own other bookings are in the way too (elsewhere every
 * booking already is, see availableSlots).
 */
function hostFree(
  ctx: Ctx,
  page: BookingPage,
  userId: string,
  start: Date,
  end: Date,
  exceptBookingId: string | null = null,
): boolean {
  if (!worksBetween(ctx, userId, start, end)) return false;
  const pad = page.bufferMinutes * 60_000;
  const [from, until] = [start.getTime() - pad, end.getTime() + pad];
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const w = wallTime(start, zone);
  const day = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  const visits = hot(
    ctx,
    `SELECT at_time, minutes FROM field_jobs WHERE user_id = ? AND day = ? AND status = 'planned'
       AND at_time IS NOT NULL AND (booking_id IS NULL OR booking_id != ?)`,
  ).all(userId, day, exceptBookingId ?? '') as { at_time: string; minutes: number }[];
  const [y, m, d] = [w.y, w.m, w.d];
  const visiting = visits.some((v) => {
    const at = minutesOf(v.at_time);
    const begins = zonedTime({ y, m, d, h: Math.floor(at / 60), mi: at % 60 }, zone).getTime();
    return begins < until && begins + v.minutes * 60_000 > from;
  });
  if (visiting) return false;
  if (blockedBetween(ctx, userId, new Date(from), new Date(until)).length > 0) return false;
  if (!page.chooseHost) return true;
  const others = hot(
    ctx,
    `SELECT starts_at, ends_at, buffer_minutes FROM bookings
     WHERE host_id = ? AND status = 'confirmed' AND id != ? AND starts_at < ? AND ends_at > ?`,
  ).all(
    userId,
    exceptBookingId ?? '',
    new Date(until + 240 * 60_000).toISOString(),
    new Date(from - 240 * 60_000).toISOString(),
  ) as { starts_at: string; ends_at: string; buffer_minutes: number }[];
  return !others.some(
    (b) =>
      Date.parse(b.starts_at) - b.buffer_minutes * 60_000 < until &&
      Date.parse(b.ends_at) + b.buffer_minutes * 60_000 > from,
  );
}

/** Bookings a page already has on each day of the business's calendar. */
function bookedPerDay(ctx: Ctx, pageId: string, zone: string, except: string | null) {
  const rows = ctx.db
    .prepare(
      "SELECT starts_at FROM bookings WHERE page_id = ? AND status = 'confirmed' AND id != ?",
    )
    .all(pageId, except ?? '') as { starts_at: string }[];
  const days = new Map<string, number>();
  for (const r of rows) {
    const day = dayKey(wallTime(new Date(r.starts_at), zone));
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return days;
}
const dayKey = (w: { y: number; m: number; d: number }) =>
  `${String(w.y)}-${String(w.m)}-${String(w.d)}`;

/**
 * The times customers can book on a page, soonest first. Each starts on the page's
 * rhythm (every `durationMinutes` from the start of the day's hours), fits inside the
 * hours, keeps the buffer clear of anything busy, and is never on a closed day, on a day
 * that has all its bookings, or at a time with no places left.
 */
export function availableSlots(
  ctx: Ctx,
  pageIdOrSlug: string,
  options: {
    from?: Date;
    to?: Date;
    ignoreBookingId?: string;
    /** Only times this person can take. */
    hostId?: string;
    /** How much longer than the page's own length it takes. */
    extraMinutes?: number;
  } = {},
  /** How far ahead to look, when it is not up to a customer. */
  daysAhead?: number,
): Slot[] {
  const page = getBookingPage(ctx, pageIdOrSlug);
  const settings = getSettings(ctx);
  const zone = settings?.timezone ?? 'UTC';
  const hours = page.availability ?? settings?.businessHours ?? DEFAULT_HOURS;
  const now = ctx.now();
  const ahead = daysAhead ?? page.daysAhead;
  const earliest = new Date(
    Math.max(now.getTime() + page.noticeMinutes * 60_000, options.from?.getTime() ?? 0),
  );
  const lastDay = new Date(now.getTime() + ahead * 86_400_000);
  const latest = options.to !== undefined && options.to < lastDay ? options.to : lastDay;
  if (earliest >= latest) return [];
  const busy = busyBetween(ctx, earliest, latest, options.ignoreBookingId ?? null);
  const pad = page.bufferMinutes * 60_000;
  const minutes = page.durationMinutes + (options.extraMinutes ?? 0);
  const length = minutes * 60_000;
  const open = minutesOf(hours.start);
  const close = hours.end === '24:00' ? 1440 : minutesOf(hours.end);
  const closed = closedDates(settings);
  const perDay =
    page.dailyLimit === null
      ? null
      : bookedPerDay(ctx, page.id, zone, options.ignoreBookingId ?? null);
  const things = pageResources(ctx);
  const mine = things.get(page.id) ?? [];
  // Pages that both name their rooms and equipment only get in each other's way over those, or
  // over a person. Anything else keeps the whole business busy.
  // shortcut: a stand-in for someone away is not counted as shared, add it if that bites.
  const able = new Set(
    listUsers(ctx)
      .filter((u) => u.disabledAt === null)
      .map((u) => u.id),
  );
  const people = (options.hostId === undefined ? page.hostIds : [options.hostId]).filter((id) =>
    able.has(id),
  );
  const inTheWay = (b: Busy) =>
    // Someone else's booking leaves this person free (see hostFree).
    !(page.chooseHost && b.hostId != null) &&
    (mine.length === 0 ||
      b.pageId === page.id ||
      !things.has(b.pageId ?? '') ||
      (b.hostId != null && page.hostIds.includes(b.hostId)));
  const slots: Slot[] = [];
  const today = wallTime(earliest, zone);
  for (let i = 0; i <= ahead + 1; i++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    if (!hours.days.includes(day.getUTCDay()) || closed.has(day.toISOString().slice(0, 10))) {
      continue;
    }
    const wall = { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate() };
    if (perDay !== null && (perDay.get(dayKey(wall)) ?? 0) >= (page.dailyLimit ?? 0)) continue;
    for (let m = open; m + minutes <= close; m += page.durationMinutes) {
      const start = zonedTime({ ...wall, h: Math.floor(m / 60), mi: m % 60 }, zone);
      const end = new Date(start.getTime() + length);
      if (start < earliest || end > latest) continue;
      // A clock change can skip or repeat this wall time; only keep true matches.
      const back = wallTime(start, zone);
      if (back.h * 60 + back.mi !== m) continue;
      const place = placeOf(page.id, start.toISOString());
      const near = busy.filter(
        (b) => b.start.getTime() < end.getTime() + pad && b.end.getTime() > start.getTime() - pad,
      );
      const left = Math.min(
        page.chooseHost ? 1 : page.capacity - near.filter((b) => b.place === place).length,
        resourceRoom(mine, things, near, { place, from: start.getTime() - pad }),
      );
      // Others in the same class are not in the way.
      const clash = near.some((b) => b.place !== place && inTheWay(b));
      if (clash || left <= 0) continue;
      const hosts = people.filter((id) =>
        hostFree(ctx, page, id, start, end, options.ignoreBookingId),
      );
      // With nobody of the page's people there, there is no time either.
      if (hosts.length > 0 || (page.hostIds.length === 0 && options.hostId === undefined)) {
        slots.push({
          start: start.toISOString(),
          end: end.toISOString(),
          ...(page.capacity > 1 ? { left } : {}),
          ...(page.chooseHost ? { hosts } : {}),
        });
      }
    }
  }
  return slots;
}

/* ------------------------------------------------------------------ bookings */

export function getBooking(ctx: Ctx, id: string): Booking {
  const row = ctx.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) as
    BookingRow | undefined;
  if (row === undefined) throw notFound('Booking', id);
  return bookingFromRow(row);
}

export function listBookings(
  ctx: Ctx,
  options: { from?: Date; to?: Date; status?: Booking['status']; contactId?: string } = {},
): Booking[] {
  return (
    ctx.db
      .prepare(
        `SELECT * FROM bookings WHERE (? IS NULL OR ends_at > ?) AND (? IS NULL OR starts_at < ?)
           AND (? IS NULL OR status = ?) AND (? IS NULL OR contact_id = ?)
         ORDER BY starts_at, created_at`,
      )
      .all(
        options.from?.toISOString() ?? null,
        options.from?.toISOString() ?? null,
        options.to?.toISOString() ?? null,
        options.to?.toISOString() ?? null,
        options.status ?? null,
        options.status ?? null,
        options.contactId ?? null,
        options.contactId ?? null,
      ) as BookingRow[]
  ).map(bookingFromRow);
}

const bookSchema = z
  .object({
    page: z.string().min(1),
    start: z.iso.datetime({ offset: true }),
    name: z.string().trim().min(1).max(200),
    email: z.email().max(254),
    note: z.string().trim().max(2000).optional(),
    /** Who they chose, on a page where they can; left out for anyone. */
    hostId: z.string().min(1).optional(),
    /** Answers to the page's questions, as its form takes them. */
    answers: z.record(z.string().max(100), z.string().max(5000)).optional(),
    /** Where the booking came from (e.g. a relay item), so it's saved once. */
    sourceRef: z.string().min(1).max(200).optional(),
    /**
     * The customer was already told the time is theirs (booked on the relay). If it no
     * longer fits, keep it and ask the team to sort it out instead of refusing.
     */
    acceptClash: z.boolean().optional(),
    /** Names of the services they add. */
    addOns: z.array(z.string().max(60)).max(10).optional(),
    /** The customer was shown a page to pay the deposit on, with this reference. */
    payRef: z.string().max(100).optional(),
  })
  .strict();
export type BookInput = z.input<typeof bookSchema>;

/** Books a time on a page. The invitation email goes out with `sendBookingEmails`. */
export function bookSlot(ctx: Ctx, input: BookInput): Booking {
  const v = parseInput(bookSchema, input, 'booking');
  if (v.sourceRef !== undefined) {
    const existing = ctx.db
      .prepare('SELECT id FROM bookings WHERE source_ref = ?')
      .get(v.sourceRef) as { id: string } | undefined;
    if (existing !== undefined) return getBooking(ctx, existing.id);
  }
  const page = getBookingPage(ctx, v.page);
  const wanted = page.chooseHost ? v.hostId : undefined;
  if (wanted !== undefined && !page.hostIds.includes(wanted) && v.acceptClash !== true) {
    throw new SamError('VALIDATION', 'Choose one of the people on this page');
  }
  const questions = pageQuestions(ctx, page);
  const given = Object.entries(v.answers ?? {});
  const answers = Object.fromEntries(
    questions.flatMap((q) => {
      const said = given.find(([k]) => k === q.key || k === `${q.key}[]`)?.[1].trim() ?? '';
      return said === '' ? [] : [[q.label, said.replaceAll('\n', ', ')]];
    }),
  );
  const start = new Date(v.start);
  const chosen = chosenAddOns(getBookingMore(ctx, page.id), v.addOns ?? [], v.acceptClash !== true);
  const extraMinutes = addedMinutes(chosen);
  const title = [page.title, ...chosen.map((a) => a.name)].join(' + ');
  const end = new Date(start.getTime() + (page.durationMinutes + extraMinutes) * 60_000);
  const [firstName, ...rest] = v.name.split(/\s+/);
  // Looked up and saved in one go, so two people never both get the last place.
  return ctx.db
    .transaction(() => {
      const together = (
        ctx.db
          .prepare(
            "SELECT * FROM bookings WHERE page_id = ? AND starts_at = ? AND status = 'confirmed' ORDER BY created_at",
          )
          .all(page.id, start.toISOString()) as BookingRow[]
      ).map(bookingFromRow);
      // Pressing Book twice for a class takes one place.
      const same = together.find((b) => b.email.toLowerCase() === v.email.toLowerCase());
      if (page.capacity > 1 && same !== undefined) return same;
      const free =
        page.active &&
        availableSlots(ctx, page.id, {
          from: start,
          to: end,
          extraMinutes,
          ...(wanted === undefined ? {} : { hostId: wanted }),
        }).some((s) => s.start === start.toISOString());
      if (!free && v.acceptClash !== true) {
        throw new SamError('CONFLICT', 'That time is no longer free. Please pick another.');
      }
      const contact = contactForEmail(
        ctx,
        v.email,
        { firstName, lastName: rest.length === 0 ? undefined : rest.join(' ') },
        'booking',
      );
      const id = ctx.newId();
      const now = timestamp(ctx);
      // A class has one host.
      const host =
        wanted ??
        (page.capacity > 1 ? together[0]?.hostId : null) ??
        nextHost(ctx, page, start, end);
      ctx.db
        .prepare(
          `INSERT INTO bookings (id, page_id, title, contact_id, name, email, note, location, starts_at, ends_at,
           buffer_minutes, status, clash, host_id, source_ref, video, answers, add_ons, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          page.id,
          title,
          contact.id,
          v.name,
          v.email,
          v.note === undefined || v.note === '' ? null : v.note,
          page.location,
          start.toISOString(),
          end.toISOString(),
          page.bufferMinutes,
          free ? 0 : 1,
          host,
          v.sourceRef ?? null,
          page.video,
          Object.keys(answers).length === 0 ? null : JSON.stringify(answers),
          chosen.length === 0 ? null : JSON.stringify(chosen),
          now,
          now,
        );
      if (v.payRef === undefined) {
        const w = wallTime(start, getSettings(ctx)?.timezone ?? 'UTC');
        const day = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
        takeVisit(ctx, { contactId: contact.id, pageId: page.id, bookingId: id, day });
      } else {
        expectPayment(ctx, {
          target: { pageId: page.id },
          contactId: contact.id,
          what: `Deposit for ${page.title}`,
          bookingId: id,
          ref: v.payRef,
          emailAfterMinutes: 10,
        });
      }
      // A customer new with this booking (or with no owner yet) becomes the host's to look after.
      if (host !== null && (contact.ownerId === null || contact.createdAt === now)) {
        updateContact(ctx, contact.id, { ownerId: host });
      }
      recordEvent(ctx, {
        type: 'booking.created',
        contactId: contact.id,
        source: 'system',
        properties: {
          bookingId: id,
          page: page.slug,
          startsAt: start.toISOString(),
          ...(host === null ? {} : { hostId: host }),
        },
      });
      // The form does the rest: fields on the contact, consent, its own automations. The booking
      // stands even when an answer does not fit.
      if (page.formId !== null && given.length > 0 && findForm(ctx, page.formId) !== null) {
        submitForm(ctx, page.formId, withPerson(ctx, page.formId, v), {
          key: `booking:${id}`,
          accept: true,
        });
      }
      if (!free) {
        createTask(ctx, {
          title: `Booking clash: ${v.name} booked ${page.title} at a time that is no longer free`,
          contactId: contact.id,
          priority: 'high',
          dueAt: now,
        });
      }
      return getBooking(ctx, id);
    })
    .immediate();
}

/** The answers with the name and email the booking page asked for itself. */
function withPerson(
  ctx: Ctx,
  formId: string,
  v: { name: string; email: string; answers?: Record<string, string> | undefined },
): Record<string, string> {
  const [first = '', ...rest] = v.name.split(/\s+/);
  const known: Record<string, string> = {
    email: v.email,
    firstName: first,
    lastName: rest.join(' '),
  };
  const about = getForm(ctx, formId).fields.flatMap((f) =>
    f.saveTo !== undefined && f.saveTo in known ? [[f.key, known[f.saveTo] ?? '']] : [],
  );
  return { ...v.answers, ...(Object.fromEntries(about) as Record<string, string>) };
}

/**
 * Books the same time again every so many weeks or months, up to a last day. Days on which that
 * time is not free are left out and named, for a person to sort out.
 */
export function repeatBooking(
  ctx: Ctx,
  id: string,
  input: { unit: 'week' | 'month'; every: number; until: string },
): { made: Booking[]; skipped: string[] } {
  const v = parseInput(
    z
      .object({
        unit: z.enum(['week', 'month']),
        every: z.number().int().min(1).max(52),
        until: z.iso.date(),
      })
      .strict(),
    input,
    'repeat',
  );
  const b = getBooking(ctx, id);
  if (b.status !== 'confirmed') throw new SamError('CONFLICT', 'This booking was cancelled');
  if (b.pageId === null) throw new SamError('CONFLICT', 'The booking page was deleted');
  if (b.seriesId !== null) throw new SamError('CONFLICT', 'This booking repeats already');
  const page = getBookingPage(ctx, b.pageId);
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const w = wallTime(new Date(b.startsAt), zone);
  const first = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  const made: Booking[] = [];
  const skipped: string[] = [];
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE bookings SET series_id = ? WHERE id = ?').run(b.id, b.id);
    for (let k = 1; ; k++) {
      const day = periodDate(first, v.unit, v.every, k);
      if (day > v.until) break;
      if (k > 104) throw new SamError('VALIDATION', 'Plan 104 bookings at most');
      const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
      const start = zonedTime({ y, m, d, h: w.h, mi: w.mi }, zone);
      const end = new Date(start.getTime() + Date.parse(b.endsAt) - Date.parse(b.startsAt));
      // Further ahead than customers may book: only what is really in the way counts.
      const free = availableSlots(
        ctx,
        page.id,
        {
          from: start,
          to: end,
          extraMinutes: addedMinutes(b.addOns),
          ...(b.hostId === null ? {} : { hostId: b.hostId }),
        },
        366 * 2,
      ).some((s) => s.start === start.toISOString());
      if (!free) {
        skipped.push(day);
        continue;
      }
      const copyId = ctx.newId();
      const now = timestamp(ctx);
      ctx.db
        .prepare(
          `INSERT INTO bookings (id, page_id, title, contact_id, name, email, note, location,
             starts_at, ends_at, buffer_minutes, status, clash, host_id, video, add_ons, series_id, created_at, updated_at)
           SELECT ?, page_id, title, contact_id, name, email, note, location, ?, ?, buffer_minutes,
             'confirmed', 0, host_id, video, add_ons, ?, ?, ? FROM bookings WHERE id = ?`,
        )
        .run(copyId, start.toISOString(), end.toISOString(), b.id, now, now, b.id);
      if (b.contactId !== null) {
        takeVisit(ctx, { contactId: b.contactId, pageId: page.id, bookingId: copyId, day });
      }
      made.push(getBooking(ctx, copyId));
    }
  })();
  return { made, skipped };
}

/** Cancels a booking and the later ones that repeat with it. Returns how many. */
export function cancelBookingAndLater(ctx: Ctx, id: string, reason?: string): number {
  const b = getBooking(ctx, id);
  const ids =
    b.seriesId === null
      ? [b.id]
      : (ctx.db
          .prepare(
            "SELECT id FROM bookings WHERE series_id = ? AND starts_at >= ? AND status = 'confirmed'",
          )
          .pluck()
          .all(b.seriesId, b.startsAt) as string[]);
  ctx.db.transaction(() => {
    for (const x of ids) cancelBooking(ctx, x, reason === undefined ? {} : { reason });
  })();
  return ids.length;
}

/** A planned visit made from a booking goes where the booking goes. */
function moveItsVisit(ctx: Ctx, b: Booking): void {
  const w = wallTime(new Date(b.startsAt), getSettings(ctx)?.timezone ?? 'UTC');
  const pad = (n: number) => String(n).padStart(2, '0');
  ctx.db
    .prepare(
      `UPDATE field_jobs SET day = ?, at_time = ?, status = ?, updated_at = ?
       WHERE booking_id = ? AND status = 'planned'`,
    )
    .run(
      `${String(w.y)}-${pad(w.m)}-${pad(w.d)}`,
      `${pad(w.h)}:${pad(w.mi)}`,
      b.status === 'cancelled' ? 'cancelled' : 'planned',
      timestamp(ctx),
      b.id,
    );
}

/** Moves a booking to another free time on its page; the customer gets an updated invitation. */
export function rescheduleBooking(
  ctx: Ctx,
  id: string,
  newStart: string,
  /** `agreed`: a person chose this time knowingly, so it need not be one customers can pick. */
  input: { by?: 'customer' | 'team'; agreed?: boolean } = {},
): Booking {
  const b = getBooking(ctx, id);
  if (b.status !== 'confirmed') throw new SamError('CONFLICT', 'This booking was cancelled');
  if (b.pageId === null) throw new SamError('CONFLICT', 'The booking page was deleted');
  const start = new Date(newStart);
  if (Number.isNaN(start.getTime())) throw new SamError('VALIDATION', 'Give the new start time');
  const length = Date.parse(b.endsAt) - Date.parse(b.startsAt);
  const end = new Date(start.getTime() + length);
  const page = getBookingPage(ctx, b.pageId);
  ctx.db
    .transaction(() => {
      const free = availableSlots(ctx, page.id, {
        from: start,
        to: end,
        ignoreBookingId: b.id,
        extraMinutes: addedMinutes(b.addOns),
        // Whoever they chose stays the one they see.
        ...(page.chooseHost && b.hostId !== null ? { hostId: b.hostId } : {}),
      });
      if (input.agreed !== true && !free.some((s) => s.start === start.toISOString())) {
        throw new SamError('CONFLICT', 'That time is not free');
      }
      ctx.db
        .prepare(
          `UPDATE bookings SET starts_at = ?, ends_at = ?, clash = 0, sequence = sequence + 1, updated_at = ?,
             video_url = CASE WHEN ? THEN NULL ELSE video_url END WHERE id = ?`,
        )
        // Someone moving to another class meets there; anybody else keeps their link.
        .run(
          start.toISOString(),
          end.toISOString(),
          timestamp(ctx),
          page.capacity > 1 && input.agreed !== true ? 1 : 0,
          b.id,
        );
      moveItsVisit(ctx, getBooking(ctx, b.id));
      if (b.contactId !== null) {
        recordEvent(ctx, {
          type: 'booking.rescheduled',
          contactId: b.contactId,
          source: 'system',
          properties: {
            bookingId: b.id,
            from: b.startsAt,
            startsAt: start.toISOString(),
            by: input.by ?? 'team',
          },
        });
      }
    })
    .immediate();
  return getBooking(ctx, b.id);
}

/** Cancels a booking; the customer gets a cancellation that removes it from their calendar. */
export function cancelBooking(
  ctx: Ctx,
  id: string,
  input: { by?: 'customer' | 'team'; reason?: string } = {},
): Booking {
  const b = getBooking(ctx, id);
  if (b.status === 'cancelled') return b;
  const now = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, sequence = sequence + 1, updated_at = ? WHERE id = ?",
      )
      .run(now, now, b.id);
    moveItsVisit(ctx, getBooking(ctx, b.id));
    giveVisitBack(ctx, b.id);
    if (b.contactId !== null) {
      recordEvent(ctx, {
        type: 'booking.cancelled',
        contactId: b.contactId,
        source: 'system',
        properties: {
          bookingId: b.id,
          startsAt: b.startsAt,
          by: input.by ?? 'team',
          reason: input.reason?.trim().slice(0, 500) ?? null,
        },
      });
    }
    endPayments(ctx, { bookingId: b.id });
  })();
  return getBooking(ctx, b.id);
}

/** Cancels from the customer's cancel link. Null if the link isn't genuine. */
export function cancelBookingByToken(ctx: Ctx, token: string): Booking | null {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'booking') return null;
  const exists = ctx.db.prepare('SELECT 1 FROM bookings WHERE id = ?').get(p.messageId);
  return exists === undefined ? null : cancelBooking(ctx, p.messageId, { by: 'customer' });
}

/** The booking a customer's link is for, while they can still change it; otherwise null. */
export function bookingToChange(ctx: Ctx, token: string): Booking | null {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'booking') return null;
  const row = ctx.db
    .prepare("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed' AND starts_at > ?")
    .get(p.messageId, timestamp(ctx)) as BookingRow | undefined;
  return row === undefined ? null : bookingFromRow(row);
}

/** Times a customer can move their booking to, by day. Empty once its page is switched off. */
export function timesToMoveTo(ctx: Ctx, booking: Booking): BookingTime[] {
  const page = booking.pageId === null ? null : getBookingPage(ctx, booking.pageId);
  if (page?.active !== true) return [];
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  return availableSlots(ctx, page.id, {
    ignoreBookingId: booking.id,
    extraMinutes: addedMinutes(booking.addOns),
    ...(page.chooseHost && booking.hostId !== null ? { hostId: booking.hostId } : {}),
  })
    .filter((s) => s.start !== booking.startsAt)
    .slice(0, 1000)
    .map((s) => {
      const l = labels(s.start, zone);
      return { start: s.start, day: l.day, time: l.time };
    });
}
export interface BookingTime {
  start: string;
  day: string;
  time: string;
}

/**
 * Moves a booking from the customer's own link, only to a time that is really free. Null if
 * the link isn't genuine or the booking can't be changed any more.
 */
export function moveBookingByToken(ctx: Ctx, token: string, start: string): Booking | null {
  const b = bookingToChange(ctx, token);
  if (b === null) return null;
  if (!timesToMoveTo(ctx, b).some((s) => s.start === start)) {
    throw new SamError('CONFLICT', 'That time was just taken. Please pick another.');
  }
  return rescheduleBooking(ctx, b.id, start, { by: 'customer' });
}

/** The customer's cancel link, when the business has a public address. */
export function bookingCancelLink(ctx: Ctx, booking: Booking): string | null {
  const base = getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '');
  if (base === undefined || booking.contactId === null) return null;
  const token = signTrackingToken(ctx, {
    kind: 'booking',
    contactId: booking.contactId,
    messageId: booking.id,
    // The relay shows this page's free times next to the cancel button.
    ...(booking.pageId === null ? {} : { page: getBookingPage(ctx, booking.pageId).slug }),
    // And only those of the person they chose.
    ...(booking.hostId === null ? {} : { host: booking.hostId }),
  });
  return `${base}/b/${token}`;
}

/** "Tuesday 8 December 2026, 09:30 (Europe/London)" */
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/**
 * Day and time labels in a time zone, built by hand so they read the same on every
 * computer (Intl's wording differs between versions): "Thursday 3 December", "09:30".
 */
function labels(iso: string, timeZone: string): { day: string; year: string; time: string } {
  const w = wallTime(new Date(iso), timeZone);
  const weekday = WEEKDAYS[new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay()] ?? '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    day: `${weekday} ${String(w.d)} ${MONTHS[w.m - 1] ?? ''}`,
    year: String(w.y),
    time: `${pad(w.h)}:${pad(w.mi)}`,
  };
}

/** "Tuesday 8 December 2026, 09:30 (Europe/London)" */
export function formatBookingTime(iso: string, timeZone: string): string {
  const l = labels(iso, timeZone);
  return `${l.day} ${l.year}, ${l.time} (${timeZone})`;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/** What else a customer should know: that they had waited for it, and what paid for it. */
function extraLines(ctx: Ctx, b: Booking): string[] {
  const waited = ctx.db.prepare('SELECT 1 FROM booking_waits WHERE booking_id = ?').get(b.id);
  const paid = paidFrom(ctx, b.id);
  return [
    ...(waited === undefined
      ? []
      : ['You asked us to book you when a time came free, and one did. If you can not come after all, please cancel, so the next person can have it.']), // prettier-ignore
    ...(paid === null ? [] : [`Paid with your ${paid.name}: ${leftWords(paid)}.`]),
  ];
}

/**
 * Emails every booking whose customer hasn't heard about its latest change: an invitation
 * for a new or moved booking, a cancellation for a cancelled one. Safe to run often.
 */
export async function sendBookingEmails(
  ctx: Ctx,
  transport: EmailTransport,
): Promise<{ sent: number; failed: number }> {
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Add your business details first');
  const zone = settings.timezone ?? 'UTC';
  const rows = ctx.db
    .prepare(
      // One that waits for its deposit is not certain yet. After three hours without word from
      // Stripe (this computer was offline, say) the customer is told anyway.
      `SELECT * FROM bookings b WHERE notified_sequence < sequence AND NOT (status = 'confirmed' AND EXISTS (
         SELECT 1 FROM online_payments p WHERE p.booking_id = b.id AND p.status = 'waiting' AND p.created_at > ?))
       -- Nor does one that still gets its video link, for half an hour.
       AND NOT (status = 'confirmed' AND video IS NOT NULL AND video_url IS NULL AND b.created_at > ?)
       ORDER BY created_at LIMIT 100`,
    )
    .all(
      new Date(ctx.now().getTime() - 3 * 3_600_000).toISOString(),
      new Date(ctx.now().getTime() - 30 * 60_000).toISOString(),
    ) as BookingRow[];
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const b = bookingFromRow(row);
    const markDone = (error: string | null) =>
      ctx.db
        .prepare('UPDATE bookings SET notified_sequence = ?, notify_error = ? WHERE id = ?')
        .run(error === null ? row.sequence : row.notified_sequence, error, b.id);
    const blocker =
      b.contactId === null ? null : sendBlocker(ctx, b.contactId, 'email', 'transactional');
    // A bounced address or a deleted contact can't be emailed; don't keep trying.
    if (b.contactId === null || blocker !== null) {
      ctx.db
        .prepare('UPDATE bookings SET notified_sequence = sequence, notify_error = ? WHERE id = ?')
        .run(blocker ?? 'the contact was deleted', b.id);
      failed++;
      continue;
    }
    const cancelled = b.status === 'cancelled';
    const when = formatBookingTime(b.startsAt, zone);
    const link = cancelled ? null : bookingCancelLink(ctx, b);
    const withdraw = withdrawUrl(ctx, 'booking', bookingReference(b));
    const subject = oneLine(
      `${cancelled ? 'Cancelled' : row.sequence > 0 ? 'Updated' : 'Confirmed'}: ${b.title} with ${settings.businessName}`,
    );
    const lines = [
      `Hi ${b.name},`,
      '',
      cancelled
        ? `Your ${b.title} on ${when} is cancelled.`
        : `Your ${b.title} is booked for ${when}.`,
      ...(cancelled || b.location === null ? [] : [`Where: ${b.location}`]),
      ...(cancelled ? [] : extraLines(ctx, b)),
      ...(link === null
        ? []
        : ['', `Need to cancel? ${link}`, 'You can pick another time there too.']),
      ...(cancelled || withdraw === null ? [] : [`Withdraw from contract here: ${withdraw}`]),
      '',
      settings.businessName,
    ];
    const html = `<!doctype html><html><body>\n${lines
      .map((l) => (l === '' ? '' : `<p>${escapeHtml(l)}</p>`))
      .join('\n')}\n</body></html>`;
    try {
      await transport.send({
        from: { name: oneLine(settings.fromName), address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        to: b.email,
        subject,
        text: lines.join('\n'),
        html,
        headers: { 'X-SAM-Booking-Id': b.id },
        messageId: `${b.id}.${String(row.sequence)}`,
        calendar: {
          method: cancelled ? 'CANCEL' : 'REQUEST',
          content: invitation({
            method: cancelled ? 'CANCEL' : 'REQUEST',
            uid: `${b.id}@sam`,
            sequence: row.sequence,
            start: new Date(b.startsAt),
            end: new Date(b.endsAt),
            summary: `${b.title} with ${settings.businessName}`,
            ...(b.note === null ? {} : { description: b.note }),
            ...(b.location === null ? {} : { location: b.location }),
            organizer: { name: settings.fromName, email: settings.fromEmail },
            attendee: { name: b.name, email: b.email },
            stamp: ctx.now(),
          }),
        },
      });
      markDone(null);
      sent++;
    } catch (error) {
      markDone((error instanceof Error ? error.message : String(error)).slice(0, 500));
      failed++;
    }
  }
  return { sent, failed };
}

/**
 * The business's bookings as an .ics calendar, so they show up in the calendar app the
 * team already uses (add it as a calendar by file or by the app's local link).
 */
export function bookingsCalendar(ctx: Ctx): string {
  const settings = getSettings(ctx);
  const upcoming = listBookings(ctx, {
    from: new Date(ctx.now().getTime() - 30 * 86_400_000),
    status: 'confirmed',
  });
  const events = upcoming.map((b) =>
    invitation({
      method: 'REQUEST',
      uid: `${b.id}@sam`,
      sequence: 0,
      start: new Date(b.startsAt),
      end: new Date(b.endsAt),
      summary: `${b.title}: ${b.name}`,
      description: [b.email, b.note].filter((x) => x !== null).join('\n'),
      ...(b.location === null ? {} : { location: b.location }),
      organizer: {
        name: settings?.fromName ?? 'SAM',
        email: settings?.fromEmail ?? 'sam@localhost',
      },
      attendee: { name: b.name, email: b.email },
      stamp: ctx.now(),
    }),
  );
  const body = events.map((e) => {
    const start = e.indexOf('BEGIN:VEVENT');
    return e.slice(start, e.indexOf('END:VEVENT') + 'END:VEVENT'.length);
  });
  return `${['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SAM//Bookings//EN', ...body, 'END:VCALENDAR'].join('\r\n')}\r\n`;
}

/* ------------------------------------------------------------------ relay */

/**
 * How many minutes can be added at each time, by who takes it ('' for anyone), in steps of
 * 15. The relay then offers only times that are long enough.
 */
function roomsFor(ctx: Ctx, page: BookingPage, addOns: AddOn[]) {
  const rooms = new Map<string, Record<string, number>>();
  for (const extraMinutes of addedLengths(addOns)) {
    for (const s of availableSlots(ctx, page.id, { extraMinutes })) {
      const room = rooms.get(s.start) ?? {};
      for (const who of ['', ...(s.hosts ?? [])]) room[who] = extraMinutes;
      rooms.set(s.start, room);
    }
  }
  return rooms;
}

/**
 * Sends every active booking page, with its free times, to the relay, which shows them at
 * <relay>/s/<site>/book/<slug>. Run it after anything that changes free time (a booking,
 * a calendar sync) and every so often, so the oldest times drop off.
 */
export async function publishBookingPages(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ pages: number; slots: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  let total = 0;
  const pages = listBookingPages(ctx)
    .filter((p) => p.active)
    .map((p) => {
      const more = getBookingMore(ctx, p.id);
      const rooms = roomsFor(ctx, p, more.addOns);
      const slots = availableSlots(ctx, p.id)
        .slice(0, 1000)
        .map((s) => {
          const l = labels(s.start, zone);
          return {
            start: s.start,
            day: l.day,
            time: l.time,
            ...(s.left === undefined ? {} : { left: s.left }),
            ...(s.hosts === undefined ? {} : { hosts: s.hosts }),
            ...(rooms.has(s.start) ? { rooms: rooms.get(s.start) } : {}),
          };
        });
      total += slots.length;
      const pay = payPage(ctx, { pageId: p.id });
      const questions = pageQuestions(ctx, p);
      const perDay = p.dailyLimit === null ? null : bookedPerDay(ctx, p.id, zone, null);
      return {
        slug: p.slug,
        title: p.title,
        description: p.description,
        durationMinutes: p.durationMinutes,
        location: p.location,
        slots,
        ...(pay === null ? {} : { pay }),
        ...(more.waiting ? { waiting: ctx.now().toISOString().slice(0, 10) } : {}),
        ...(more.addOns.length === 0
          ? {}
          : {
              addOns: more.addOns.map((a) => ({
                name: a.name,
                minutes: a.minutes,
                price: a.price === 0 ? null : formatMoney(toCents(a.price), defaultCurrency(ctx)),
              })),
            }),
        ...(more.noShowCents === null
          ? {}
          : {
              fee: `If you do not come, or cancel less than ${String(more.freeCancelHours)} hours before, it costs ${formatMoney(more.noShowCents, defaultCurrency(ctx))}. We email you a page to save your card for that. Nothing is charged when you book.`,
            }),
        ...(p.chooseHost
          ? {
              hosts: listUsers(ctx)
                .filter((u) => p.hostIds.includes(u.id) && u.disabledAt === null)
                .map((u) => ({ id: u.id, name: u.name, photo: getPhoto(ctx, u.id) })),
            }
          : {}),
        ...(questions.length === 0
          ? {}
          : {
              questions: questions.map((q) => ({
                key: q.key,
                label: q.label,
                type: q.type,
                required: q.required === true,
                ...(q.options === undefined ? {} : { options: q.options }),
              })),
            }),
        // How many more bookings each day takes, so the relay closes a day by itself.
        ...(perDay === null
          ? {}
          : {
              dayLeft: Object.fromEntries(
                slots.map((s) => [
                  s.day,
                  (p.dailyLimit ?? 0) -
                    (perDay.get(dayKey(wallTime(new Date(s.start), zone))) ?? 0),
                ]),
              ),
            }),
      };
    });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/booking`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeZone: zone, pages }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the booking pages: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return { pages: pages.length, slots: total };
}

/** The time went while the request was on its way: the old one stays, and a person helps. */
function askToMove(ctx: Ctx, token: string, start: string): void {
  const b = bookingToChange(ctx, token);
  if (b === null || b.startsAt === start) return;
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const wanted = Number.isNaN(Date.parse(start)) ? 'another time' : formatBookingTime(start, zone);
  createTask(ctx, {
    title: `${b.name} wants to move their booking, but that time is gone`.slice(0, 200),
    details: `${b.title} is still on ${formatBookingTime(b.startsAt, zone)}. They asked for ${wanted}. Offer them another time.`,
    contactId: b.contactId,
    priority: 'high',
    dueAt: timestamp(ctx),
  });
}

/** Saves a booking, move or cancellation made on the relay (see applyRelayItem). */
export function receiveRelayBooking(ctx: Ctx, data: unknown, key: string): void {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const o = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (typeof o.cancel === 'string') {
    // Unknown or forged links are ignored: there's nothing to cancel.
    cancelBookingByToken(ctx, o.cancel);
    return;
  }
  if (typeof o.move === 'string') {
    try {
      moveBookingByToken(ctx, o.move, str(o.start));
    } catch (error) {
      if (!isSamError(error)) throw error;
      askToMove(ctx, o.move, str(o.start));
    }
    return;
  }
  if (typeof o.wait === 'object' && o.wait !== null) {
    const w = o.wait as Record<string, unknown>;
    joinWaitingList(ctx, {
      page: str(o.slug),
      name: str(o.name),
      email: str(o.email),
      day: str(w.day),
      part: str(w.part) as WaitInput['part'],
      sourceRef: key,
    });
    return;
  }
  bookSlot(ctx, {
    page: str(o.slug),
    start: str(o.start),
    name: str(o.name),
    email: str(o.email),
    ...(typeof o.note === 'string' && o.note.trim() !== '' ? { note: o.note } : {}),
    sourceRef: key,
    acceptClash: true,
    ...(typeof o.payRef === 'string' ? { payRef: o.payRef } : {}),
    ...(typeof o.host === 'string' ? { hostId: o.host } : {}),
    ...(Array.isArray(o.addOns) ? { addOns: o.addOns.map(str) } : {}),
    ...(typeof o.answers === 'object' && o.answers !== null
      ? { answers: o.answers as Record<string, string> }
      : {}),
  });
}

/* ------------------------------------------------------------------ waiting list */

export interface BookingWait {
  id: string;
  pageId: string;
  contactId: string;
  name: string;
  email: string;
  day: string;
  part: 'any' | 'morning' | 'afternoon';
  status: 'waiting' | 'booked' | 'gone';
  bookingId: string | null;
  createdAt: string;
}
const waitSchema = z
  .object({
    page: z.string().min(1),
    name: z.string().trim().min(1).max(200),
    email: z.email().max(254),
    day: z.iso.date(),
    part: z.enum(['any', 'morning', 'afternoon']),
    sourceRef: z.string().max(200).optional(),
  })
  .strict();
export type WaitInput = z.input<typeof waitSchema>;

const WAIT = `SELECT id, page_id AS pageId, contact_id AS contactId, name, email, day, part, status,
  booking_id AS bookingId, created_at AS createdAt FROM booking_waits`;

/** People who wait for a time on a page, or on every page; first in line first. */
export const listWaits = (ctx: Ctx, pageId: string | null = null): BookingWait[] =>
  ctx.db
    .prepare(
      `${WAIT} WHERE status = 'waiting' AND (? IS NULL OR page_id = ?) ORDER BY day, created_at, id`,
    )
    .all(pageId, pageId) as BookingWait[];

/** Puts someone in line for a day. Asking twice keeps their first place. */
export function joinWaitingList(ctx: Ctx, input: WaitInput): BookingWait {
  const v = parseInput(waitSchema, input, 'waiting list');
  const page = getBookingPage(ctx, v.page);
  return ctx.db.transaction(() => {
    const [firstName, ...rest] = v.name.split(/\s+/);
    const contact = contactForEmail(
      ctx,
      v.email,
      { firstName, lastName: rest.length === 0 ? undefined : rest.join(' ') },
      'booking',
    );
    const had = ctx.db
      .prepare(
        `${WAIT} WHERE source_ref = ? OR (page_id = ? AND contact_id = ? AND day = ? AND status = 'waiting')`,
      )
      .get(v.sourceRef ?? null, page.id, contact.id, v.day) as BookingWait | undefined;
    if (had !== undefined) return had;
    const id = ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO booking_waits (id, page_id, contact_id, name, email, day, part, status, source_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      )
      .run(id, page.id, contact.id, v.name, v.email, v.day, v.part, v.sourceRef ?? null, timestamp(ctx)); // prettier-ignore
    return ctx.db.prepare(`${WAIT} WHERE id = ?`).get(id) as BookingWait;
  })();
}

/** Takes someone off the list. */
export function leaveWaitingList(ctx: Ctx, id: string): void {
  ctx.db
    .prepare("UPDATE booking_waits SET status = 'gone' WHERE id = ? AND status = 'waiting'")
    .run(id);
}

/** Books people in line for whom a time came free, first come first served. Safe to run often. */
export function fillWaits(ctx: Ctx): Booking[] {
  const made: Booking[] = [];
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const w = wallTime(ctx.now(), zone);
  const today = new Date(Date.UTC(w.y, w.m - 1, w.d)).toISOString().slice(0, 10);
  ctx.db
    .prepare("UPDATE booking_waits SET status = 'gone' WHERE status = 'waiting' AND day < ?")
    .run(today);
  for (const x of listWaits(ctx)) {
    const page = getBookingPage(ctx, x.pageId);
    if (!page.active) continue;
    const [y = 0, m = 1, d = 1] = x.day.split('-').map(Number);
    const at = (h: number) => zonedTime({ y, m, d, h, mi: 0 }, zone);
    const midnight = zonedTime({ y, m, d: d + 1, h: 0, mi: 0 }, zone);
    const had = ctx.db
      .prepare(
        `SELECT 1 FROM bookings WHERE page_id = ? AND contact_id = ? AND status = 'confirmed'
           AND starts_at >= ? AND starts_at < ?`,
      )
      .get(page.id, x.contactId, at(0).toISOString(), midnight.toISOString());
    // They found a time themselves.
    if (had !== undefined) {
      leaveWaitingList(ctx, x.id);
      continue;
    }
    const slot = availableSlots(ctx, page.id, {
      from: at(x.part === 'afternoon' ? 12 : 0),
      to: midnight,
    }).find((s) => x.part !== 'morning' || new Date(s.start) < at(12));
    if (slot === undefined) continue;
    const b = bookSlot(ctx, {
      page: page.id,
      start: slot.start,
      name: x.name,
      email: x.email,
      ...(payPage(ctx, { pageId: page.id }) === null ? {} : { payRef: `wait-${x.id}` }),
    });
    ctx.db
      .prepare("UPDATE booking_waits SET status = 'booked', booking_id = ? WHERE id = ?")
      .run(b.id, x.id);
    made.push(b);
  }
  return made;
}
