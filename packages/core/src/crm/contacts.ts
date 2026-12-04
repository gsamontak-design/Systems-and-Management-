import { z } from 'zod';
import { SamError } from '../errors.js';
import { findCompanyByDomain, getCompany } from './companies.js';
import { timestamp, type Ctx } from './context.js';
import { recordEvent } from '../events/events.js';
import { applyCustomValues, type CustomValues } from './customFields.js';
import { companyDomainFromEmail, normalizeEmail, normalizePhone } from './normalize.js';
import { DEFAULT_PAGE_SIZE, pageInput, toPage, type Page } from './pagination.js';
import { checkOwner } from './owners.js';
import { likePattern, notFound, parseInput } from './validation.js';

export const LIFECYCLE_STAGES = [
  'subscriber',
  'lead',
  'marketing_qualified',
  'sales_qualified',
  'opportunity',
  'customer',
  'evangelist',
  'other',
] as const;
export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];

export interface Contact {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  companyId: string | null;
  lifecycleStage: LifecycleStage;
  source: string | null;
  /** The team member who looks after this contact, or null. */
  ownerId: string | null;
  custom: CustomValues;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

interface ContactRow {
  id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  company_id: string | null;
  lifecycle_stage: LifecycleStage;
  source: string | null;
  owner_id: string | null;
  custom: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

const name = z.string().trim().max(100).nullish();

const createSchema = z
  .object({
    email: z.string().nullish(),
    firstName: name,
    lastName: name,
    phone: z.string().nullish(),
    companyId: z.string().min(1).nullish(),
    lifecycleStage: z.enum(LIFECYCLE_STAGES).optional(),
    source: z.string().trim().max(100).nullish(),
    ownerId: z.string().min(1).nullish(),
    custom: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateSchema = createSchema.partial().strict();

export type ContactInput = z.input<typeof createSchema>;
export type ContactPatch = z.input<typeof updateSchema>;

export interface CreateContactOptions {
  /** Link the contact to an existing company whose domain matches a work email. Default true. */
  autoAssociateCompany?: boolean;
}

function fromRow(r: ContactRow): Contact {
  return {
    id: r.id,
    email: r.email,
    firstName: r.first_name,
    lastName: r.last_name,
    phone: r.phone,
    companyId: r.company_id,
    lifecycleStage: r.lifecycle_stage,
    source: r.source,
    ownerId: r.owner_id,
    custom: JSON.parse(r.custom) as CustomValues,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

function invalid(path: string, message: string): SamError {
  return new SamError('VALIDATION', `Invalid contact: ${path}: ${message}`, {
    details: { issues: [{ path, message }] },
  });
}

function blankToNull(value: string | null | undefined): string | null | undefined {
  return typeof value === 'string' && value.trim() === '' ? null : value;
}

function emailOrThrow(raw: string | null): string | null {
  if (raw === null) return null;
  const email = normalizeEmail(raw);
  if (email === null) throw invalid('email', 'not a valid email address');
  return email;
}

function phoneOrThrow(raw: string | null): string | null {
  if (raw === null) return null;
  const phone = normalizePhone(raw);
  if (phone === null) throw invalid('phone', 'not a valid phone number');
  return phone;
}

function assertEmailFree(ctx: Ctx, email: string | null, selfId?: string): void {
  if (email === null) return;
  const existing = ctx.db.prepare('SELECT id FROM contacts WHERE email = ?').get(email) as
    { id: string } | undefined;
  if (existing !== undefined && existing.id !== selfId) {
    throw new SamError('CONFLICT', `A contact with email ${email} already exists`, {
      details: { existingId: existing.id, field: 'email' },
    });
  }
}

function assertIdentifiable(
  row: Pick<ContactRow, 'email' | 'phone' | 'first_name' | 'last_name'>,
): void {
  if (
    row.email === null &&
    row.phone === null &&
    row.first_name === null &&
    row.last_name === null
  ) {
    throw invalid('email', 'a contact needs an email, phone or name');
  }
}

export function getContact(ctx: Ctx, id: string): Contact {
  const row = ctx.db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as
    ContactRow | undefined;
  if (row === undefined) throw notFound('Contact', id);
  return fromRow(row);
}

export function findContactByEmail(ctx: Ctx, rawEmail: string): Contact | null {
  const email = normalizeEmail(rawEmail);
  if (email === null) return null;
  const row = ctx.db.prepare('SELECT * FROM contacts WHERE email = ?').get(email) as
    ContactRow | undefined;
  return row === undefined ? null : fromRow(row);
}

export function createContact(
  ctx: Ctx,
  input: ContactInput,
  options: CreateContactOptions = {},
): Contact {
  const v = parseInput(createSchema, input, 'contact');
  checkOwner(ctx, v.ownerId);
  const email = emailOrThrow(blankToNull(v.email) ?? null);
  const phone = phoneOrThrow(blankToNull(v.phone) ?? null);
  let companyId = v.companyId ?? null;
  if (companyId !== null) {
    getCompany(ctx, companyId);
  } else if (email !== null && options.autoAssociateCompany !== false) {
    const domain = companyDomainFromEmail(email);
    companyId = domain === null ? null : (findCompanyByDomain(ctx, domain)?.id ?? null);
  }
  const at = timestamp(ctx);
  const row: ContactRow = {
    id: ctx.newId(),
    email,
    first_name: blankToNull(v.firstName) ?? null,
    last_name: blankToNull(v.lastName) ?? null,
    phone,
    company_id: companyId,
    lifecycle_stage: v.lifecycleStage ?? 'subscriber',
    source: blankToNull(v.source) ?? null,
    owner_id: v.ownerId ?? null,
    custom: JSON.stringify(applyCustomValues(ctx, 'contact', {}, v.custom)),
    created_at: at,
    updated_at: at,
    archived_at: null,
  };
  assertIdentifiable(row);
  assertEmailFree(ctx, email);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO contacts (id, email, first_name, last_name, phone, company_id, lifecycle_stage,
           source, owner_id, custom, created_at, updated_at, archived_at)
         VALUES (@id, @email, @first_name, @last_name, @phone, @company_id, @lifecycle_stage,
           @source, @owner_id, @custom, @created_at, @updated_at, @archived_at)`,
      )
      .run(row);
    recordEvent(ctx, {
      type: 'contact.created',
      contactId: row.id,
      source: 'system',
      properties: { source: row.source, lifecycleStage: row.lifecycle_stage },
    });
  })();
  return fromRow(row);
}

function pick<T>(next: T | undefined, current: T): T {
  return next === undefined ? current : next;
}

export function updateContact(ctx: Ctx, id: string, patch: ContactPatch): Contact {
  const v = parseInput(updateSchema, patch, 'contact update');
  const c = getContact(ctx, id);
  if (v.ownerId !== c.ownerId) checkOwner(ctx, v.ownerId);
  const email = v.email === undefined ? c.email : emailOrThrow(blankToNull(v.email) ?? null);
  const phone = v.phone === undefined ? c.phone : phoneOrThrow(blankToNull(v.phone) ?? null);
  const companyId = pick(v.companyId, c.companyId);
  if (companyId !== null && companyId !== c.companyId) getCompany(ctx, companyId);
  const row = {
    id,
    email,
    first_name: pick(blankToNull(v.firstName), c.firstName),
    last_name: pick(blankToNull(v.lastName), c.lastName),
    phone,
    company_id: companyId,
    lifecycle_stage: v.lifecycleStage ?? c.lifecycleStage,
    source: pick(blankToNull(v.source), c.source),
    owner_id: pick(v.ownerId, c.ownerId),
    custom: JSON.stringify(applyCustomValues(ctx, 'contact', c.custom, v.custom)),
    updated_at: timestamp(ctx),
  };
  assertIdentifiable(row);
  assertEmailFree(ctx, email, id);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE contacts SET email = @email, first_name = @first_name, last_name = @last_name,
           phone = @phone, company_id = @company_id, lifecycle_stage = @lifecycle_stage,
           source = @source, owner_id = @owner_id, custom = @custom, updated_at = @updated_at
         WHERE id = @id`,
      )
      .run(row);
    recordChanges(ctx, c, getContact(ctx, id));
  })();
  return getContact(ctx, id);
}

export function setContactArchived(ctx: Ctx, id: string, archived: boolean): Contact {
  const current = getContact(ctx, id);
  if ((current.archivedAt !== null) === archived) return current;
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE contacts SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archived ? at : null, at, id);
    recordEvent(ctx, {
      type: archived ? 'contact.archived' : 'contact.restored',
      contactId: id,
      source: 'system',
    });
  })();
  return getContact(ctx, id);
}

const TRACKED_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'phone',
  'companyId',
  'lifecycleStage',
  'source',
  'ownerId',
] as const;

/** Writes what changed to the timeline: one `contact.updated`, plus `contact.lifecycle_changed`. */
function recordChanges(ctx: Ctx, before: Contact, after: Contact): void {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of TRACKED_FIELDS) {
    if (before[field] !== after[field]) changes[field] = { from: before[field], to: after[field] };
  }
  const keys = new Set([...Object.keys(before.custom), ...Object.keys(after.custom)]);
  for (const key of keys) {
    if (before.custom[key] !== after.custom[key]) {
      changes[`custom.${key}`] = {
        from: before.custom[key] ?? null,
        to: after.custom[key] ?? null,
      };
    }
  }
  if (Object.keys(changes).length === 0) return;
  recordEvent(ctx, {
    type: 'contact.updated',
    contactId: after.id,
    source: 'system',
    properties: { changes },
  });
  if (before.lifecycleStage !== after.lifecycleStage) {
    recordEvent(ctx, {
      type: 'contact.lifecycle_changed',
      contactId: after.id,
      source: 'system',
      properties: { from: before.lifecycleStage, to: after.lifecycleStage },
    });
  }
}

const listSchema = z
  .object({
    ...pageInput,
    search: z.string().trim().min(1).optional(),
    lifecycleStage: z.enum(LIFECYCLE_STAGES).optional(),
    companyId: z.string().min(1).optional(),
    /** A team member's id, or "none" for contacts nobody looks after. */
    ownerId: z.string().min(1).optional(),
  })
  .strict();
export type ContactListOptions = z.input<typeof listSchema>;

export function listContacts(ctx: Ctx, options: ContactListOptions = {}): Page<Contact> {
  const v = parseInput(listSchema, options, 'contact list options');
  const limit = v.limit ?? DEFAULT_PAGE_SIZE;
  const where: string[] = [];
  const params: unknown[] = [];
  if (v.includeArchived !== true) where.push('archived_at IS NULL');
  if (v.after !== undefined) {
    where.push('id > ?');
    params.push(v.after);
  }
  if (v.lifecycleStage !== undefined) {
    where.push('lifecycle_stage = ?');
    params.push(v.lifecycleStage);
  }
  if (v.companyId !== undefined) {
    where.push('company_id = ?');
    params.push(v.companyId);
  }
  if (v.ownerId === 'none') where.push('owner_id IS NULL');
  else if (v.ownerId !== undefined) {
    where.push('owner_id = ?');
    params.push(v.ownerId);
  }
  if (v.search !== undefined) {
    const fields = ['email', 'first_name', 'last_name', 'phone', "first_name || ' ' || last_name"];
    where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    const p = likePattern(v.search);
    params.push(...fields.map(() => p));
  }
  const sql = `SELECT * FROM contacts ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id LIMIT ?`;
  const rows = ctx.db.prepare(sql).all(...params, limit + 1) as ContactRow[];
  return toPage(rows, limit, fromRow);
}
