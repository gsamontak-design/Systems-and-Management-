import { z } from 'zod';
import { SamError } from '../errors.js';
import { findCompanyByDomain, getCompany } from './companies.js';
import { hot, timestamp, type Ctx } from './context.js';
import { recordEvent } from '../events/events.js';
import { applyCustomValues, type CustomValues } from './customFields.js';
import { logChanges, madeByAi } from './history.js';
import { hasLabelSql } from './labels.js';
import { companyDomainFromEmail, normalizeEmail, normalizePhone } from './normalize.js';
import { DEFAULT_PAGE_SIZE, pageInput, toPage, type Page } from './pagination.js';
import { checkEntryRules, checkEntryRulesOnUpdate } from './entryRules.js';
import { checkOwner, nextLeadOwner } from './owners.js';
import { territoryOwner } from './territories.js';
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
  country: string | null;
  region: string | null;
  postcode: string | null;
  custom: CustomValues;
  labels: string[];
  /** Which AI made it (and who approved that), or null when people did. */
  madeByAi: string | null;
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
  country: string | null;
  region: string | null;
  postcode: string | null;
  custom: string;
  labels: string;
  made_by_ai: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  email_label?: EmailLabel | null;
}

/** What kind of address an email is. */
export const EMAIL_LABELS = ['work', 'home', 'other'] as const;
export type EmailLabel = (typeof EMAIL_LABELS)[number];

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
    country: name,
    region: name,
    postcode: z.string().trim().max(20).nullish(),
    custom: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateSchema = createSchema.partial().strict();

export type ContactInput = z.input<typeof createSchema>;
export type ContactPatch = z.input<typeof updateSchema>;

export interface CreateContactOptions {
  /** Link the contact to an existing company whose domain matches a work email. Default true. */
  autoAssociateCompany?: boolean;
  /**
   * They came to the business by themselves (a form, a booking, an email): shared out to the
   * team in turn, and never turned away because a required detail is still missing.
   */
  arrival?: boolean;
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
    country: r.country,
    region: r.region,
    postcode: r.postcode,
    custom: JSON.parse(r.custom) as CustomValues,
    labels: JSON.parse(r.labels) as string[],
    madeByAi: r.made_by_ai,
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

/** Who has an address, as their main email or another one. */
const BY_EMAIL = `SELECT id FROM contacts WHERE email = @email
  UNION ALL SELECT contact_id FROM contact_emails WHERE address = @email`;

/** Refuses an address that is already on someone else. */
export function assertEmailFree(ctx: Ctx, email: string | null, selfId?: string): void {
  if (email === null) return;
  const existing = hot(ctx, BY_EMAIL).get({ email }) as { id: string } | undefined;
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

/** Finds the person with this address, whether it is their main email or another one. */
export function findContactByEmail(ctx: Ctx, rawEmail: string): Contact | null {
  const email = normalizeEmail(rawEmail);
  if (email === null) return null;
  const row = hot(ctx, BY_EMAIL).get({ email }) as { id: string } | undefined;
  return row === undefined ? null : getContact(ctx, row.id);
}

export interface OtherEmail {
  address: string;
  label: EmailLabel;
  /** Marketing email goes here instead of to the main address. */
  marketing: boolean;
}

/** A person's addresses besides their main one, oldest first. */
export function otherEmails(ctx: Ctx, contactId: string): OtherEmail[] {
  return (
    hot(
      ctx,
      `SELECT address, label, marketing FROM contact_emails WHERE contact_id = ?
       ORDER BY created_at, rowid`,
    ).all(contactId) as { address: string; label: EmailLabel; marketing: number }[]
  ).map((r) => ({ ...r, marketing: r.marketing === 1 }));
}

/** Every address of a person, the main one first. */
export function allEmails(ctx: Ctx, contact: Pick<Contact, 'id' | 'email'>): string[] {
  return [contact.email, ...otherEmails(ctx, contact.id).map((o) => o.address)].filter(
    (a) => a !== null,
  );
}

/** Where this person's marketing email goes: the address chosen for it, else the main one. */
export function marketingEmail(ctx: Ctx, contact: Pick<Contact, 'id' | 'email'>): string | null {
  return otherEmails(ctx, contact.id).find((o) => o.marketing)?.address ?? contact.email;
}

/** What kind of address the main one is, if anyone said. */
export function mainEmailLabel(ctx: Ctx, contactId: string): EmailLabel | null {
  const row = ctx.db.prepare('SELECT email_label FROM contacts WHERE id = ?').get(contactId) as
    { email_label: EmailLabel | null } | undefined;
  return row?.email_label ?? null;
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
  const place = {
    country: blankToNull(v.country) ?? null,
    region: blankToNull(v.region) ?? null,
    postcode: blankToNull(v.postcode) ?? null,
  };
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
    ...place,
    custom: JSON.stringify(applyCustomValues(ctx, 'contact', {}, v.custom)),
    labels: '[]',
    made_by_ai: madeByAi(ctx),
    created_at: at,
    updated_at: at,
    archived_at: null,
  };
  assertIdentifiable(row);
  assertEmailFree(ctx, email);
  if (v.ownerId === undefined) {
    row.owner_id =
      territoryOwner(ctx, place, companyId) ??
      (options.arrival === true ? nextLeadOwner(ctx) : null);
  }
  if (options.arrival !== true) checkEntryRules(ctx, 'contact', fromRow(row));
  ctx.db.transaction(() => {
    hot(
      ctx,
      `INSERT INTO contacts (id, email, first_name, last_name, phone, company_id, lifecycle_stage,
           source, owner_id, country, region, postcode, custom, made_by_ai, created_at, updated_at, archived_at)
         VALUES (@id, @email, @first_name, @last_name, @phone, @company_id, @lifecycle_stage,
           @source, @owner_id, @country, @region, @postcode, @custom, @made_by_ai, @created_at, @updated_at, @archived_at)`,
    ).run(row);
    recordEvent(ctx, {
      type: 'contact.created',
      contactId: row.id,
      source: 'system',
      properties: { source: row.source, lifecycleStage: row.lifecycle_stage },
    });
  })();
  return fromRow(row);
}

export function insertOtherEmail(
  ctx: Ctx,
  contactId: string,
  address: string,
  label: EmailLabel,
  at: string,
): void {
  ctx.db
    .prepare(
      'INSERT INTO contact_emails (address, contact_id, label, created_at) VALUES (?, ?, ?, ?)',
    )
    .run(address, contactId, label, at);
}

function pick<T>(next: T | undefined, current: T): T {
  return next === undefined ? current : next;
}

export function updateContact(ctx: Ctx, id: string, patch: ContactPatch): Contact {
  const v = parseInput(updateSchema, patch, 'contact update');
  const c = getContact(ctx, id);
  if (v.ownerId !== c.ownerId) checkOwner(ctx, v.ownerId);
  const others = otherEmails(ctx, id);
  const wanted = v.email === undefined ? c.email : emailOrThrow(blankToNull(v.email) ?? null);
  // Taking the main address away leaves the next one as the main.
  const email = wanted ?? others[0]?.address ?? null;
  const promoted = others.find((o) => o.address === email);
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
    country: pick(blankToNull(v.country), c.country),
    region: pick(blankToNull(v.region), c.region),
    postcode: pick(blankToNull(v.postcode), c.postcode),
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
           source = @source, owner_id = @owner_id, country = @country, region = @region,
           postcode = @postcode, custom = @custom, updated_at = @updated_at
         WHERE id = @id`,
      )
      .run(row);
    if (email !== c.email) {
      const oldLabel = mainEmailLabel(ctx, id);
      ctx.db
        .prepare('UPDATE contacts SET email_label = ? WHERE id = ?')
        .run(promoted?.label ?? null, id);
      // Another address made the main one swaps places with it.
      if (promoted !== undefined) {
        ctx.db.prepare('DELETE FROM contact_emails WHERE address = ?').run(promoted.address);
        if (wanted !== null && c.email !== null) {
          insertOtherEmail(ctx, id, c.email, oldLabel ?? 'other', row.updated_at);
        }
      }
    }
    checkEntryRulesOnUpdate(ctx, 'contact', c, getContact(ctx, id));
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
    logChanges(ctx, 'contact', current, getContact(ctx, id), ['archivedAt']);
    recordEvent(ctx, {
      type: archived ? 'contact.archived' : 'contact.restored',
      contactId: id,
      source: 'system',
    });
  })();
  return getContact(ctx, id);
}

export const TRACKED_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'phone',
  'companyId',
  'lifecycleStage',
  'source',
  'ownerId',
  'country',
  'region',
  'postcode',
] as const;

/**
 * Writes what changed to the field history and the timeline: one `contact.updated`, plus
 * `contact.lifecycle_changed`.
 */
function recordChanges(ctx: Ctx, before: Contact, after: Contact): void {
  const changes = logChanges(ctx, 'contact', before, after, TRACKED_FIELDS);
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
    label: z.string().min(1).optional(),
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
  if (v.label !== undefined) {
    where.push(hasLabelSql('labels'));
    params.push(v.label);
  }
  if (v.search !== undefined) {
    const fields = ['email', 'first_name', 'last_name', 'phone', "first_name || ' ' || last_name"];
    where.push(
      `(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(' OR ')}
        OR id IN (SELECT contact_id FROM contact_emails WHERE address LIKE ? ESCAPE '\\'))`,
    );
    const p = likePattern(v.search);
    params.push(...fields.map(() => p), p);
  }
  const sql = `SELECT * FROM contacts ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id LIMIT ?`;
  const rows = ctx.db.prepare(sql).all(...params, limit + 1) as ContactRow[];
  return toPage(rows, limit, fromRow);
}

/** What the public API's description is made from. */
export const contactSchemas = { create: createSchema, update: updateSchema, list: listSchema };
