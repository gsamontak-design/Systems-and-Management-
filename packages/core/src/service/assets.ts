import { z } from 'zod';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { likePattern, notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { getTicket, listTickets, type Ticket } from './tickets.js';

/**
 * Equipment (like Halo's assets): the laptops, servers and licences a customer has, so a
 * ticket can say which one it is about, and the team hears before a warranty or licence
 * runs out.
 */
export const ASSET_STATUSES = ['active', 'in_repair', 'retired'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
/** Days ahead that a renewal is warned about. */
export const RENEWAL_WARNING_DAYS = 30;

export interface Asset {
  id: string;
  name: string;
  /** What it is, e.g. laptop, server, software, licence or other (free text). */
  kind: string;
  serial: string | null;
  status: AssetStatus;
  companyId: string | null;
  companyName: string | null;
  contactId: string | null;
  contactName: string | null;
  purchasedOn: string | null;
  /** When its warranty or licence runs out. */
  renewsOn: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AssetRow {
  id: string;
  name: string;
  kind: string;
  serial: string | null;
  status: AssetStatus;
  company_id: string | null;
  company_name: string | null;
  contact_id: string | null;
  contact_name: string | null;
  purchased_on: string | null;
  renews_on: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: AssetRow): Asset => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  serial: r.serial,
  status: r.status,
  companyId: r.company_id,
  companyName: r.company_name,
  contactId: r.contact_id,
  contactName: r.contact_name === '' ? null : r.contact_name,
  purchasedOn: r.purchased_on,
  renewsOn: r.renews_on,
  notes: r.notes,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const SELECT = `SELECT a.*, co.name AS company_name,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name
  FROM assets a LEFT JOIN companies co ON co.id = a.company_id
  LEFT JOIN contacts c ON c.id = a.contact_id`;

const day = z.iso.date();
const fields = {
  name: z.string().trim().min(1).max(200),
  kind: z.string().trim().min(1).max(50),
  serial: z.string().trim().min(1).max(200).nullable(),
  status: z.enum(ASSET_STATUSES),
  companyId: z.string().min(1).nullable(),
  contactId: z.string().min(1).nullable(),
  purchasedOn: day.nullable(),
  renewsOn: day.nullable(),
  notes: z.string().trim().max(5000).nullable(),
};
const updateSchema = z.object(fields).partial().strict();
const createSchema = updateSchema.extend({ name: fields.name }).strict();
export type UpdateAssetInput = z.input<typeof updateSchema>;
export type CreateAssetInput = z.input<typeof createSchema>;

export function getAsset(ctx: Ctx, id: string): Asset {
  const row = ctx.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as AssetRow | undefined;
  if (row === undefined) throw notFound('Equipment', id);
  return fromRow(row);
}

function checkLinks(ctx: Ctx, v: UpdateAssetInput): void {
  if (v.companyId != null) getCompany(ctx, v.companyId);
  if (v.contactId != null) getContact(ctx, v.contactId);
}

export function createAsset(ctx: Ctx, input: CreateAssetInput): Asset {
  const v = parseInput(createSchema, input, 'equipment');
  checkLinks(ctx, v);
  // With only a person given, the equipment belongs to their company too.
  const companyId =
    v.companyId ?? (v.contactId == null ? null : getContact(ctx, v.contactId).companyId);
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO assets (id, name, kind, serial, status, company_id, contact_id, purchased_on,
         renews_on, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.name,
      v.kind ?? 'other',
      v.serial ?? null,
      v.status ?? 'active',
      companyId,
      v.contactId ?? null,
      v.purchasedOn ?? null,
      v.renewsOn ?? null,
      v.notes ?? null,
      at,
      at,
    );
  return getAsset(ctx, id);
}

export function updateAsset(ctx: Ctx, id: string, patch: UpdateAssetInput): Asset {
  const v = parseInput(updateSchema, patch, 'equipment change');
  const before = getAsset(ctx, id);
  checkLinks(ctx, v);
  const next = { ...before, ...v };
  ctx.db
    .prepare(
      `UPDATE assets SET name = ?, kind = ?, serial = ?, status = ?, company_id = ?, contact_id = ?,
         purchased_on = ?, renews_on = ?, notes = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      next.name,
      next.kind,
      next.serial,
      next.status,
      next.companyId,
      next.contactId,
      next.purchasedOn,
      next.renewsOn,
      next.notes,
      timestamp(ctx),
      id,
    );
  return getAsset(ctx, id);
}

/** Deletes the item; tickets about it stay, no longer linked. */
export function deleteAsset(ctx: Ctx, id: string): void {
  getAsset(ctx, id);
  ctx.db.prepare('DELETE FROM assets WHERE id = ?').run(id);
}

const listSchema = z
  .object({
    companyId: z.string().min(1).optional(),
    contactId: z.string().min(1).optional(),
    status: z.enum(ASSET_STATUSES).optional(),
    /** Part of the name or serial number. */
    search: z.string().trim().max(200).optional(),
  })
  .strict();

/** Equipment, by name (at most 500). */
export function listAssets(ctx: Ctx, query: z.input<typeof listSchema> = {}): Asset[] {
  const q = parseInput(listSchema, query, 'equipment search');
  const where: string[] = [];
  const params: string[] = [];
  if (q.companyId !== undefined) {
    where.push('a.company_id = ?');
    params.push(q.companyId);
  }
  if (q.contactId !== undefined) {
    where.push('a.contact_id = ?');
    params.push(q.contactId);
  }
  if (q.status !== undefined) {
    where.push('a.status = ?');
    params.push(q.status);
  }
  if (q.search !== undefined && q.search !== '') {
    where.push("(a.name LIKE ? ESCAPE '\\' OR a.serial LIKE ? ESCAPE '\\')");
    params.push(likePattern(q.search), likePattern(q.search));
  }
  const rows = ctx.db
    .prepare(
      `${SELECT} ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
       ORDER BY a.name COLLATE NOCASE, a.id LIMIT 500`,
    )
    .all(...params) as AssetRow[];
  return rows.map(fromRow);
}

/** The tickets about one item of equipment. */
export function assetTickets(ctx: Ctx, id: string): Ticket[] {
  getAsset(ctx, id);
  return listTickets(ctx, { assetId: id, limit: 500 }).items;
}

/** Says which item a ticket is about, or (with null) that it is about none. */
export function linkTicketAsset(ctx: Ctx, ticketId: string, assetId: string | null): Ticket {
  getTicket(ctx, ticketId);
  if (assetId !== null) getAsset(ctx, assetId);
  ctx.db
    .prepare('UPDATE tickets SET asset_id = ?, updated_at = ? WHERE id = ?')
    .run(assetId, timestamp(ctx), ticketId);
  return getTicket(ctx, ticketId);
}

/**
 * Tells the team, once per item and renewal date, when a warranty or licence runs out in
 * the next 30 days (an `asset.renewal_due` event). Run it daily or more often.
 */
export function checkAssetRenewals(ctx: Ctx): number {
  const today = ctx.now().toISOString().slice(0, 10);
  const until = new Date(ctx.now().getTime() + RENEWAL_WARNING_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const due = ctx.db
    .prepare(
      `${SELECT} WHERE a.status != 'retired' AND a.renews_on >= ? AND a.renews_on <= ?
       ORDER BY a.renews_on, a.id`,
    )
    .all(today, until) as AssetRow[];
  let told = 0;
  for (const a of due.map(fromRow)) {
    const key = `renewal:${a.id}:${a.renewsOn ?? ''}`;
    if (ctx.db.prepare('SELECT 1 FROM events WHERE idempotency_key = ?').get(key) !== undefined) {
      continue;
    }
    recordEvent(ctx, {
      type: 'asset.renewal_due',
      ...(a.contactId === null ? {} : { contactId: a.contactId }),
      ...(a.companyId === null ? {} : { companyId: a.companyId }),
      source: 'system',
      properties: {
        assetId: a.id,
        name: a.name,
        renewsOn: a.renewsOn,
        for: a.contactName ?? a.companyName,
      },
      idempotencyKey: key,
    });
    told += 1;
  }
  return told;
}

/** What the public API's description is made from. */
export const assetSchemas = { create: createSchema, update: updateSchema, list: listSchema };
