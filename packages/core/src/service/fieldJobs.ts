import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { attachFile } from '../crm/files.js';
import { getPlace } from '../crm/places.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { businessDate } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { getUser } from '../team/users.js';
import { distanceKm } from '../util/distanceKm.js';
import { routeLength, visitOrder } from '../util/visitOrder.js';
import { getBooking } from './booking.js';
import { wallTime } from './calendar.js';
import { getTicket } from './tickets.js';

/**
 * Visits: work at the customer's place. Who goes, on which day and in what order, what was
 * done, photos, and the customer's signature under it. The order is worked out on this
 * computer, in straight lines between the places on the customer map; no map service is asked.
 */
export interface FieldJob {
  id: string;
  title: string;
  details: string | null;
  address: string | null;
  contactId: string | null;
  contactName: string | null;
  contactPhone: string | null;
  companyId: string | null;
  companyName: string | null;
  ticketId: string | null;
  bookingId: string | null;
  userId: string | null;
  userName: string | null;
  day: string;
  /** A time agreed with the customer, where the business is. */
  atTime: string | null;
  minutes: number;
  status: 'planned' | 'done' | 'cancelled';
  workDone: string | null;
  signedName: string | null;
  signedDrawing: string | null;
  signedAt: string | null;
  doneAt: string | null;
  /** Where the customer is on the map, if known. */
  place: { lat: number; lng: number } | null;
  photos: { fileId: string; name: string }[];
}

interface JobRow {
  id: string;
  title: string;
  details: string | null;
  address: string | null;
  contact_id: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  company_id: string | null;
  company_name: string | null;
  ticket_id: string | null;
  booking_id: string | null;
  user_id: string | null;
  user_name: string | null;
  day: string;
  at_time: string | null;
  minutes: number;
  status: FieldJob['status'];
  work_done: string | null;
  signed_name: string | null;
  signed_drawing: string | null;
  signed_at: string | null;
  done_at: string | null;
}

const SELECT = `SELECT j.*, co.name AS company_name, u.name AS user_name, c.phone AS contact_phone,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name
  FROM field_jobs j LEFT JOIN contacts c ON c.id = j.contact_id
  LEFT JOIN companies co ON co.id = j.company_id LEFT JOIN users u ON u.id = j.user_id`;

function fromRow(ctx: Ctx, r: JobRow): FieldJob {
  const place =
    (r.contact_id === null ? null : getPlace(ctx, 'contact', r.contact_id)) ??
    (r.company_id === null ? null : getPlace(ctx, 'company', r.company_id));
  return {
    id: r.id,
    title: r.title,
    details: r.details,
    address: r.address,
    contactId: r.contact_id,
    contactName: r.contact_name,
    contactPhone: r.contact_phone,
    companyId: r.company_id,
    companyName: r.company_name,
    ticketId: r.ticket_id,
    bookingId: r.booking_id,
    userId: r.user_id,
    userName: r.user_name,
    day: r.day,
    atTime: r.at_time,
    minutes: r.minutes,
    status: r.status,
    workDone: r.work_done,
    signedName: r.signed_name,
    signedDrawing: r.signed_drawing,
    signedAt: r.signed_at,
    doneAt: r.done_at,
    place: place === null ? null : { lat: place.lat, lng: place.lng },
    photos: ctx.db
      .prepare(
        `SELECT f.id AS fileId, f.name FROM field_job_photos p JOIN files f ON f.id = p.file_id
         WHERE p.job_id = ? ORDER BY f.created_at, f.id`,
      )
      .all(r.id) as FieldJob['photos'],
  };
}

export function getFieldJob(ctx: Ctx, id: string): FieldJob {
  const row = ctx.db.prepare(`${SELECT} WHERE j.id = ?`).get(id) as JobRow | undefined;
  if (row === undefined) throw notFound('Visit', id);
  return fromRow(ctx, row);
}

const day = z.iso.date();
const listSchema = z
  .object({
    day: day.optional(),
    /** Null: those nobody has yet. */
    userId: z.string().min(1).nullable().optional(),
    ticketId: z.string().min(1).optional(),
  })
  .strict();

/** Visits in the order they are planned (at most 500). */
export function listFieldJobs(ctx: Ctx, query: z.input<typeof listSchema> = {}): FieldJob[] {
  const q = parseInput(listSchema, query, 'list of visits');
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE (@day IS NULL OR j.day = @day)
           AND (@anyone = 1 OR j.user_id IS @userId) AND (@ticketId IS NULL OR j.ticket_id = @ticketId)
         ORDER BY j.day DESC, j.position, coalesce(j.at_time, '99'), j.created_at, j.id LIMIT 500`,
      )
      .all({
        day: q.day ?? null,
        anyone: q.userId === undefined ? 1 : 0,
        userId: q.userId ?? null,
        ticketId: q.ticketId ?? null,
      }) as JobRow[]
  ).map((r) => fromRow(ctx, r));
}

/** How far apart the visits of a list are, in this order and in straight lines. */
export const visitsKm = (jobs: FieldJob[]): number =>
  routeLength(
    jobs
      .filter((j) => j.status !== 'cancelled')
      .map((j) => ({ lat: j.place?.lat ?? null, lng: j.place?.lng ?? null })),
    distanceKm,
  );

const id = z.string().min(1).nullable();
const updateSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    details: z.string().trim().max(5000).nullable(),
    address: z.string().trim().max(500).nullable(),
    contactId: id,
    companyId: id,
    userId: id,
    day,
    atTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time like 09:30')
      .nullable(),
    minutes: z.number().int().min(5).max(1440),
    status: z.enum(['planned', 'cancelled']),
  })
  .partial()
  .strict();
const createSchema = updateSchema
  .omit({ status: true })
  .extend({ ticketId: id.optional() })
  .required({ title: true, day: true });
export type FieldJobInput = z.input<typeof createSchema>;
export type FieldJobPatch = z.input<typeof updateSchema>;

function check(ctx: Ctx, v: FieldJobPatch): void {
  if (v.contactId != null) getContact(ctx, v.contactId);
  if (v.companyId != null) getCompany(ctx, v.companyId);
  if (v.userId != null) getUser(ctx, v.userId);
}

const last = (ctx: Ctx, onDay: string): number =>
  ctx.db
    .prepare('SELECT coalesce(max(position), 0) + 1 FROM field_jobs WHERE day = ?')
    .pluck()
    .get(onDay) as number;

/** Plans a visit. Customer and address come from the ticket and the customer when left out. */
export function createFieldJob(
  ctx: Ctx,
  input: FieldJobInput,
  bookingId: string | null = null,
): FieldJob {
  const v = parseInput(createSchema, input, 'visit');
  check(ctx, v);
  const ticket = v.ticketId == null ? null : getTicket(ctx, v.ticketId);
  const contactId = v.contactId ?? ticket?.contactId ?? null;
  const contact = contactId === null ? null : getContact(ctx, contactId);
  const companyId = v.companyId ?? ticket?.companyId ?? contact?.companyId ?? null;
  const from =
    contact?.postcode != null || companyId === null ? contact : getCompany(ctx, companyId);
  const known = [from?.postcode, from?.region].filter((x) => x != null && x !== '').join(', ');
  const newId = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO field_jobs (id, title, details, address, contact_id, company_id, ticket_id,
         booking_id, user_id, day, at_time, minutes, position, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)`,
    )
    .run(
      newId,
      v.title,
      v.details ?? null,
      v.address ?? (known === '' ? null : known),
      contactId,
      companyId,
      ticket?.id ?? null,
      bookingId,
      v.userId ?? null,
      v.day,
      v.atTime ?? null,
      v.minutes ?? 60,
      last(ctx, v.day),
      at,
      at,
    );
  return getFieldJob(ctx, newId);
}

/** Makes a booking a visit: its time, customer, place and host. Each makes one. */
export function fieldJobFromBooking(ctx: Ctx, bookingId: string): FieldJob {
  const b = getBooking(ctx, bookingId);
  if (b.status !== 'confirmed') throw new SamError('CONFLICT', 'This booking was cancelled');
  if (ctx.db.prepare('SELECT 1 FROM field_jobs WHERE booking_id = ?').get(b.id) !== undefined) {
    throw new SamError('CONFLICT', 'There is a visit for this booking already');
  }
  const start = new Date(b.startsAt);
  const w = wallTime(start, getSettings(ctx)?.timezone ?? 'UTC');
  return createFieldJob(
    ctx,
    {
      title: `${b.title}: ${b.name}`.slice(0, 200),
      details: b.note,
      ...(b.location === null ? {} : { address: b.location.slice(0, 500) }),
      contactId: b.contactId,
      userId: b.hostId,
      day: businessDate(ctx, start),
      atTime: `${String(w.h).padStart(2, '0')}:${String(w.mi).padStart(2, '0')}`,
      minutes: Math.min(
        1440,
        Math.max(5, Math.round((Date.parse(b.endsAt) - start.getTime()) / 60_000)),
      ),
    },
    b.id,
  );
}

export function updateFieldJob(ctx: Ctx, jobId: string, patch: FieldJobPatch): FieldJob {
  const v = parseInput(updateSchema, patch, 'visit');
  const before = getFieldJob(ctx, jobId);
  if (before.status === 'done') {
    throw new SamError('CONFLICT', 'This visit is done. Open it again before changing it.');
  }
  check(ctx, v);
  const next = { ...before, ...given(v) };
  ctx.db
    .prepare(
      `UPDATE field_jobs SET title = ?, details = ?, address = ?, contact_id = ?, company_id = ?,
         user_id = ?, day = ?, at_time = ?, minutes = ?, status = ?, updated_at = ?,
         position = CASE WHEN day = ? THEN position ELSE ? END WHERE id = ?`,
    )
    .run(
      next.title,
      next.details,
      next.address,
      next.contactId,
      next.companyId,
      next.userId,
      next.day,
      next.atTime,
      next.minutes,
      next.status,
      timestamp(ctx),
      next.day,
      last(ctx, next.day),
      jobId,
    );
  return getFieldJob(ctx, jobId);
}

/** Its photos stay on the ticket or customer they belong to. */
export function deleteFieldJob(ctx: Ctx, jobId: string): void {
  getFieldJob(ctx, jobId);
  ctx.db.prepare('DELETE FROM field_jobs WHERE id = ?').run(jobId);
}

/** Puts the visits in the order given. */
export function setVisitOrder(ctx: Ctx, ids: string[]): FieldJob[] {
  const wanted = parseInput(z.array(z.string()).min(1).max(100), ids, 'order');
  const jobs = [...new Set(wanted)].map((x) => getFieldJob(ctx, x));
  const set = ctx.db.prepare('UPDATE field_jobs SET position = ? WHERE id = ?');
  ctx.db.transaction(() => {
    jobs.forEach((j, i) => set.run(i + 1, j.id));
  })();
  return jobs;
}

/** Works out a short order for these visits of one day (see visitOrder.ts), and keeps it. */
export function planVisitOrder(
  ctx: Ctx,
  ids: string[],
): { jobs: FieldJob[]; kmBefore: number; km: number; withoutPlace: number } {
  const wanted = parseInput(z.array(z.string()).min(1).max(100), ids, 'visits');
  const jobs = wanted.map((x) => getFieldJob(ctx, x)).filter((j) => j.status !== 'cancelled');
  if (new Set(jobs.map((j) => j.day)).size > 1) {
    throw new SamError('VALIDATION', 'Plan one day at a time');
  }
  const order = visitOrder(
    jobs.map((j) => ({
      id: j.id,
      lat: j.place?.lat ?? null,
      lng: j.place?.lng ?? null,
      at: j.atTime,
    })),
    distanceKm,
  );
  const sorted = order.length === 0 ? [] : setVisitOrder(ctx, order);
  return {
    jobs: sorted,
    kmBefore: visitsKm(jobs),
    km: visitsKm(sorted),
    withoutPlace: jobs.filter((j) => j.place === null).length,
  };
}

/** Keeps a photo with the visit's ticket, person or company, and shows it on the visit. */
export function addJobPhoto(
  ctx: Ctx,
  workspace: Workspace,
  jobId: string,
  file: { name: string; data: string },
): FieldJob {
  const j = getFieldJob(ctx, jobId);
  if (j.signedAt !== null) {
    throw new SamError('CONFLICT', 'The customer signed this visit, so it can not change');
  }
  if (!/\.(jpe?g|png|heic|webp|gif)$/i.test(file.name)) {
    throw new SamError('VALIDATION', 'Choose a photo (JPG, PNG, HEIC, WebP or GIF)');
  }
  const [recordType, recordId] =
    j.ticketId !== null
      ? (['ticket', j.ticketId] as const)
      : j.contactId !== null
        ? (['contact', j.contactId] as const)
        : (['company', j.companyId] as const);
  if (recordId === null) {
    throw new SamError('CONFLICT', 'Say who the visit is for first; photos are kept with them');
  }
  const saved = attachFile(ctx, workspace, { recordType, recordId, ...file });
  ctx.db
    .prepare('INSERT INTO field_job_photos (id, job_id, file_id) VALUES (?, ?, ?)')
    .run(ctx.newId(), jobId, saved.id);
  return getFieldJob(ctx, jobId);
}

const finishSchema = z
  .object({
    workDone: z.string().trim().min(1).max(5000),
    /** The customer signs under exactly these words. */
    signedName: z.string().trim().min(1).max(200).nullish(),
    signedDrawing: z
      .string()
      .max(20_000)
      .regex(/^\d{1,3},\d{1,3}([ ;]\d{1,3},\d{1,3})*$/, 'is not a drawing')
      .nullish(),
  })
  .strict()
  .refine((v) => v.signedDrawing == null || v.signedName != null, 'needs the name of who signed');

export function finishFieldJob(
  ctx: Ctx,
  jobId: string,
  input: z.input<typeof finishSchema>,
): FieldJob {
  const v = parseInput(finishSchema, input, 'visit');
  const j = getFieldJob(ctx, jobId);
  if (j.status !== 'planned') {
    throw new SamError(
      'CONFLICT',
      j.status === 'done' ? 'This visit is done already' : 'This visit was cancelled',
    );
  }
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `UPDATE field_jobs SET status = 'done', work_done = ?, signed_name = ?, signed_drawing = ?,
         signed_at = ?, done_at = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      v.workDone,
      v.signedName ?? null,
      v.signedDrawing ?? null,
      v.signedName == null ? null : at,
      at,
      at,
      jobId,
    );
  return getFieldJob(ctx, jobId);
}

/** Opens a finished visit again. What the customer signed no longer holds, so it goes. */
export function reopenFieldJob(ctx: Ctx, jobId: string): FieldJob {
  if (getFieldJob(ctx, jobId).status !== 'done') {
    throw new SamError('CONFLICT', 'This visit is not done');
  }
  ctx.db
    .prepare(
      `UPDATE field_jobs SET status = 'planned', signed_name = NULL, signed_drawing = NULL,
         signed_at = NULL, done_at = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(timestamp(ctx), jobId);
  return getFieldJob(ctx, jobId);
}
