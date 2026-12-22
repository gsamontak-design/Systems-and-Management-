import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { endPayments, expectPayment, renewRef } from '../revenue/expectPayment.js';

/**
 * Events people sign up for: an open day, a class, a webinar. (In the code they are
 * "gatherings", because `events` is the timeline.) Guests come in through a normal form or are
 * added by hand; when the places are gone, the next ones wait, and move up by themselves when
 * a place frees up. Every change is on the guest's timeline, so automations can follow up.
 */
export const GUEST_STATUSES = ['invited', 'coming', 'waiting', 'came', 'missed'] as const;
export type GuestStatus = (typeof GUEST_STATUSES)[number];

export interface Gathering {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string | null;
  place: string | null;
  onlineUrl: string | null;
  /** How many people fit; null means no limit. */
  places: number | null;
  details: string | null;
  /** Everyone who answers this form signs up. */
  formId: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  counts: Record<GuestStatus, number>;
}
export interface Guest {
  contactId: string;
  name: string;
  email: string | null;
  status: GuestStatus;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  starts_at: string;
  ends_at: string | null;
  place: string | null;
  online_url: string | null;
  places: number | null;
  details: string | null;
  form_id: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

const time = z.iso.datetime({ offset: true }).transform((t) => new Date(t).toISOString());
const gatheringSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    startsAt: time,
    endsAt: time.nullable().optional(),
    place: z.string().trim().min(1).max(300).nullable().optional(),
    onlineUrl: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .optional(),
    places: z.number().int().min(1).max(100_000).nullable().optional(),
    details: z.string().trim().min(1).max(5000).nullable().optional(),
    formId: z.string().min(1).nullable().optional(),
  })
  .strict()
  .refine((g) => g.endsAt == null || g.endsAt > g.startsAt, {
    path: ['endsAt'],
    error: 'must be after the start',
  });
export type GatheringInput = z.input<typeof gatheringSchema>;

function fromRow(ctx: Ctx, r: Row): Gathering {
  const counts = { invited: 0, coming: 0, waiting: 0, came: 0, missed: 0 };
  for (const c of ctx.db
    .prepare(
      'SELECT status, count(*) AS n FROM gathering_guests WHERE gathering_id = ? GROUP BY status',
    )
    .all(r.id) as { status: GuestStatus; n: number }[])
    counts[c.status] = c.n;
  return {
    id: r.id,
    name: r.name,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    place: r.place,
    onlineUrl: r.online_url,
    places: r.places,
    details: r.details,
    formId: r.form_id,
    cancelledAt: r.cancelled_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    counts,
  };
}

export function getGathering(ctx: Ctx, id: string): Gathering {
  const row = ctx.db.prepare('SELECT * FROM gatherings WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Event', id);
  return fromRow(ctx, row);
}

/** All events, the latest start first. */
export function listGatherings(ctx: Ctx): Gathering[] {
  return (
    ctx.db.prepare('SELECT * FROM gatherings ORDER BY starts_at DESC, id DESC').all() as Row[]
  ).map((r) => fromRow(ctx, r));
}

export function listGuests(ctx: Ctx, id: string): Guest[] {
  getGathering(ctx, id);
  const rows = ctx.db
    .prepare(
      `SELECT x.contact_id, x.status, x.updated_at, c.email,
         trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS name
       FROM gathering_guests x JOIN contacts c ON c.id = x.contact_id
       WHERE x.gathering_id = ? ORDER BY x.updated_at, x.rowid`,
    )
    .all(id) as {
    contact_id: string;
    status: GuestStatus;
    updated_at: string;
    email: string | null;
    name: string;
  }[];
  return rows.map((r) => ({
    contactId: r.contact_id,
    name: r.name === '' ? (r.email ?? 'No name') : r.name,
    email: r.email,
    status: r.status,
    updatedAt: r.updated_at,
  }));
}

type Checked = z.output<typeof gatheringSchema>;

/** A form can sign people up for one coming event at a time, so nobody lands in two. */
function checkFormFree(ctx: Ctx, v: Checked, selfId: string | null): void {
  if (v.formId == null) return;
  const form = ctx.db.prepare('SELECT archived_at FROM forms WHERE id = ?').get(v.formId) as
    { archived_at: string | null } | undefined;
  if (form === undefined) throw notFound('Form', v.formId);
  if (form.archived_at !== null) throw new SamError('VALIDATION', 'That form is switched off');
  const other = ctx.db
    .prepare(
      `SELECT name FROM gatherings WHERE form_id = ? AND id IS NOT ? AND cancelled_at IS NULL
         AND coalesce(ends_at, starts_at) > ? LIMIT 1`,
    )
    .get(v.formId, selfId, timestamp(ctx)) as { name: string } | undefined;
  if (other !== undefined) {
    throw new SamError('CONFLICT', `That form already signs people up for “${other.name}”`);
  }
}

const columns = (v: Checked) => ({
  name: v.name,
  starts_at: v.startsAt,
  ends_at: v.endsAt ?? null,
  place: v.place ?? null,
  online_url: v.onlineUrl ?? null,
  places: v.places ?? null,
  details: v.details ?? null,
  form_id: v.formId ?? null,
});

export function createGathering(ctx: Ctx, input: GatheringInput): Gathering {
  const v = parseInput(gatheringSchema, input, 'event');
  checkFormFree(ctx, v, null);
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO gatherings (id, name, starts_at, ends_at, place, online_url, places, details,
         form_id, created_at, updated_at)
       VALUES (@id, @name, @starts_at, @ends_at, @place, @online_url, @places, @details,
         @form_id, @at, @at)`,
    )
    .run({ id, at: timestamp(ctx), ...columns(v) });
  return getGathering(ctx, id);
}

export function updateGathering(ctx: Ctx, id: string, patch: Partial<GatheringInput>): Gathering {
  const g = getGathering(ctx, id);
  const v = parseInput(
    gatheringSchema,
    {
      name: g.name,
      startsAt: g.startsAt,
      endsAt: g.endsAt,
      place: g.place,
      onlineUrl: g.onlineUrl,
      places: g.places,
      details: g.details,
      formId: g.formId,
      ...patch,
    },
    'event',
  );
  if (v.formId !== g.formId) checkFormFree(ctx, v, id);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE gatherings SET name = @name, starts_at = @starts_at, ends_at = @ends_at,
           place = @place, online_url = @online_url, places = @places, details = @details,
           form_id = @form_id, updated_at = @at WHERE id = @id`,
      )
      .run({ id, at: timestamp(ctx), ...columns(v) });
    fillPlaces(ctx, id);
  })();
  return getGathering(ctx, id);
}

export function deleteGathering(ctx: Ctx, id: string): void {
  getGathering(ctx, id);
  ctx.db.prepare('DELETE FROM gatherings WHERE id = ?').run(id);
}

const EVENT_OF: Record<GuestStatus, string> = {
  invited: 'event.invited',
  coming: 'event.signed_up',
  waiting: 'event.waitlisted',
  came: 'event.attended',
  missed: 'event.missed',
};

function tell(
  ctx: Ctx,
  g: Gathering,
  contactId: string,
  type: string,
  extra: Record<string, unknown> = {},
  idempotencyKey?: string,
): void {
  recordEvent(ctx, {
    type,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    contactId,
    source: 'system',
    properties: {
      gatheringId: g.id,
      name: g.name,
      startsAt: g.startsAt,
      ...(g.place === null ? {} : { place: g.place }),
      ...(g.onlineUrl === null ? {} : { onlineUrl: g.onlineUrl }),
      ...extra,
    },
  });
}

/** Calls an event off. Everyone coming or waiting gets it on their timeline. */
export function cancelGathering(ctx: Ctx, id: string): Gathering {
  const g = getGathering(ctx, id);
  if (g.cancelledAt !== null) return g;
  ctx.db.transaction(() => {
    const at = timestamp(ctx);
    ctx.db
      .prepare('UPDATE gatherings SET cancelled_at = ?, updated_at = ? WHERE id = ?')
      .run(at, at, id);
    for (const guest of listGuests(ctx, id)) {
      if (guest.status === 'coming' || guest.status === 'waiting')
        tell(ctx, g, guest.contactId, 'event.cancelled');
      endPayments(ctx, { gatheringId: id, contactId: guest.contactId });
    }
  })();
  return getGathering(ctx, id);
}

function statusOf(ctx: Ctx, id: string, contactId: string): GuestStatus | null {
  const row = ctx.db
    .prepare('SELECT status FROM gathering_guests WHERE gathering_id = ? AND contact_id = ?')
    .get(id, contactId) as { status: GuestStatus } | undefined;
  return row?.status ?? null;
}

function setStatus(
  ctx: Ctx,
  g: Gathering,
  contactId: string,
  status: GuestStatus,
  extra: Record<string, unknown> = {},
): void {
  ctx.db
    .prepare(
      `INSERT INTO gathering_guests (gathering_id, contact_id, status, added_at, updated_at)
       VALUES (@id, @contactId, @status, @at, @at)
       ON CONFLICT DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
    )
    .run({ id: g.id, contactId, status, at: timestamp(ctx) });
  tell(ctx, g, contactId, EVENT_OF[status], extra);
}

/** Places still free. Someone who didn't come had a place too. */
export function freePlaces(g: Pick<Gathering, 'places' | 'counts'>): number {
  return g.places === null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, g.places - g.counts.coming - g.counts.came - g.counts.missed);
}

/** For an event with a price (revenue/expectPayment.ts). */
const askToPay = (
  ctx: Ctx,
  g: Gathering,
  contactId: string,
  how: { ref?: string; emailAfterMinutes: number | null },
) => {
  expectPayment(ctx, { target: { gatheringId: g.id }, contactId, what: g.name, ...how });
};

/** Gives free places to those waiting longest, until the event starts. */
function fillPlaces(ctx: Ctx, id: string): void {
  const g = getGathering(ctx, id);
  if (g.cancelledAt !== null || g.startsAt <= timestamp(ctx)) return;
  const free = freePlaces(g);
  const next = listGuests(ctx, id).filter((x) => x.status === 'waiting');
  for (const guest of next.slice(0, free)) {
    setStatus(ctx, g, guest.contactId, 'coming', { fromWaitingList: true });
    askToPay(ctx, g, guest.contactId, { emailAfterMinutes: 0 });
  }
}

const isPlaced = (s: GuestStatus | null) => s === 'coming' || s === 'came' || s === 'missed';

/**
 * Gives someone a place, or puts them on the waiting list when it is full. `online` is set for
 * someone who signed up on the website, with the reference of the pay page they were shown.
 */
export function signUpGuest(
  ctx: Ctx,
  id: string,
  contactId: string,
  online?: { payRef: string | undefined },
): GuestStatus {
  return ctx.db.transaction(() => {
    const g = getGathering(ctx, id);
    getContact(ctx, contactId);
    if (g.cancelledAt !== null) throw new SamError('CONFLICT', `“${g.name}” was cancelled`);
    const now = statusOf(ctx, id, contactId);
    if (now === 'coming' || now === 'came' || now === 'waiting') {
      if (online?.payRef !== undefined) renewRef(ctx, id, contactId, online.payRef);
      return now;
    }
    const status = isPlaced(now) || freePlaces(g) > 0 ? 'coming' : 'waiting';
    setStatus(ctx, g, contactId, status);
    if (status === 'coming' && now !== 'missed') {
      if (online === undefined) askToPay(ctx, g, contactId, { emailAfterMinutes: null });
      // An older relay showed no pay page, so nothing was asked.
      else if (online.payRef !== undefined) {
        askToPay(ctx, g, contactId, { ref: online.payRef, emailAfterMinutes: 10 });
      }
    }
    return status;
  })();
}

const inviteSchema = z.array(z.string().min(1)).min(1).max(1000);

/** Notes who was invited; people already on the guest list stay as they are. */
export function inviteGuests(ctx: Ctx, id: string, contactIds: string[]): { invited: number } {
  const ids = parseInput(inviteSchema, contactIds, 'guests');
  return ctx.db.transaction(() => {
    const g = getGathering(ctx, id);
    if (g.cancelledAt !== null) throw new SamError('CONFLICT', `“${g.name}” was cancelled`);
    let invited = 0;
    for (const contactId of ids) {
      getContact(ctx, contactId);
      if (statusOf(ctx, id, contactId) !== null) continue;
      setStatus(ctx, g, contactId, 'invited');
      invited++;
    }
    return { invited };
  })();
}

/** Marks who came and who didn't. Someone who just turned up counts as came. */
export function markGuest(
  ctx: Ctx,
  id: string,
  contactId: string,
  status: 'came' | 'missed',
): void {
  const s = parseInput(z.enum(['came', 'missed']), status, 'attendance');
  ctx.db.transaction(() => {
    const g = getGathering(ctx, id);
    const now = statusOf(ctx, id, contactId);
    if (now === null) throw notFound('Guest', contactId);
    if (now !== s) setStatus(ctx, g, contactId, s);
  })();
}

/** Takes someone off the guest list; the next one waiting gets their place. */
export function removeGuest(ctx: Ctx, id: string, contactId: string): void {
  ctx.db.transaction(() => {
    const g = getGathering(ctx, id);
    if (statusOf(ctx, id, contactId) === null) throw notFound('Guest', contactId);
    ctx.db
      .prepare('DELETE FROM gathering_guests WHERE gathering_id = ? AND contact_id = ?')
      .run(id, contactId);
    tell(ctx, g, contactId, 'event.left');
    endPayments(ctx, { gatheringId: id, contactId });
    fillPlaces(ctx, id);
  })();
}

/** Someone answered a form `at` this time: signs them up if the form belongs to an open event. */
export function signUpFromForm(
  ctx: Ctx,
  formId: string,
  contactId: string,
  at: Date,
  payRef?: string,
): void {
  const open = ctx.db
    .prepare(
      `SELECT id FROM gatherings WHERE form_id = ? AND cancelled_at IS NULL
         AND coalesce(ends_at, starts_at) > ?`,
    )
    .all(formId, at.toISOString()) as { id: string }[];
  for (const g of open) signUpGuest(ctx, g.id, contactId, { payRef });
}

/**
 * Notes "it starts within a day" once for everyone coming, so an automation can send a
 * reminder. Moving the event to another time gives a new reminder.
 */
export function remindGuests(ctx: Ctx): number {
  const soon = ctx.db
    .prepare(
      `SELECT x.gathering_id AS id, x.contact_id AS contactId FROM gathering_guests x
       JOIN gatherings g ON g.id = x.gathering_id
       WHERE x.status = 'coming' AND g.cancelled_at IS NULL AND g.starts_at > ? AND g.starts_at <= ?
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.idempotency_key =
           'gathering:' || g.id || ':' || x.contact_id || ':' || g.starts_at)`,
    )
    .all(timestamp(ctx), new Date(ctx.now().getTime() + 86_400_000).toISOString()) as {
    id: string;
    contactId: string;
  }[];
  for (const { id, contactId } of soon) {
    const g = getGathering(ctx, id);
    tell(
      ctx,
      g,
      contactId,
      'event.starting_soon',
      {},
      `gathering:${id}:${contactId}:${g.startsAt}`,
    );
  }
  return soon.length;
}

/** Moves a merged duplicate's places to the person who stays, who keeps the better of the two. */
export function mergeGuests(ctx: Ctx, fromContactId: string, toContactId: string): void {
  const rank = `CASE status WHEN 'invited' THEN 0 WHEN 'waiting' THEN 1 WHEN 'coming' THEN 2
    WHEN 'missed' THEN 3 ELSE 4 END`;
  const ids = guestOf(ctx, fromContactId);
  ctx.db
    .prepare(
      `DELETE FROM gathering_guests AS x WHERE contact_id IN (@from, @to) AND EXISTS (
         SELECT 1 FROM (SELECT gathering_id, contact_id, ${rank} AS r FROM gathering_guests) y
         WHERE y.gathering_id = x.gathering_id AND y.contact_id IN (@from, @to)
           AND y.contact_id <> x.contact_id
           AND (y.r > ${rank} OR (y.r = ${rank} AND x.contact_id = @from)))`,
    )
    .run({ from: fromContactId, to: toContactId });
  ctx.db
    .prepare('UPDATE gathering_guests SET contact_id = ? WHERE contact_id = ?')
    .run(toContactId, fromContactId);
  for (const id of ids) fillPlaces(ctx, id);
}

const guestOf = (ctx: Ctx, contactId: string): string[] =>
  (
    ctx.db
      .prepare('SELECT gathering_id AS id FROM gathering_guests WHERE contact_id = ?')
      .all(contactId) as {
      id: string;
    }[]
  ).map((r) => r.id);

/** For an erased person: off every guest list, and their places go to those waiting. */
export function forgetGuest(ctx: Ctx, contactId: string): void {
  const ids = guestOf(ctx, contactId);
  ctx.db.prepare('DELETE FROM gathering_guests WHERE contact_id = ?').run(contactId);
  for (const id of ids) fillPlaces(ctx, id);
}
