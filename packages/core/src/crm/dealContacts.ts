import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { getDeal, type Deal } from './deals.js';
import { notFound, parseInput } from './validation.js';

/**
 * Several people on one deal, each with a role (like HubSpot's deal associations with labels
 * and Salesforce's contact roles). The deal's own contact stays its main contact.
 */
export const DEAL_ROLES = [
  'decision_maker',
  'champion',
  'influencer',
  'user',
  'billing',
  'other',
] as const;
export type DealRole = (typeof DEAL_ROLES)[number];
const roleSchema = z.enum(DEAL_ROLES);

export interface DealContact {
  contact: Contact;
  /** Null for a main contact who has not been given a role. */
  role: DealRole | null;
  /** The deal's main contact (deals.contact_id). */
  main: boolean;
}

function roleOf(ctx: Ctx, dealId: string, contactId: string): DealRole | undefined {
  const row = ctx.db
    .prepare('SELECT role FROM deal_contacts WHERE deal_id = ? AND contact_id = ?')
    .get(dealId, contactId) as { role: DealRole } | undefined;
  return row?.role;
}

/** Everyone on a deal: the main contact first, then the others in the order they were added. */
export function dealContacts(ctx: Ctx, dealId: string): DealContact[] {
  const deal = getDeal(ctx, dealId);
  const rows = ctx.db
    .prepare('SELECT contact_id, role FROM deal_contacts WHERE deal_id = ? ORDER BY created_at')
    .all(dealId) as { contact_id: string; role: DealRole }[];
  const out: DealContact[] = [];
  if (deal.contactId !== null) {
    const role = rows.find((r) => r.contact_id === deal.contactId)?.role ?? null;
    out.push({ contact: getContact(ctx, deal.contactId), role, main: true });
  }
  for (const r of rows) {
    if (r.contact_id === deal.contactId) continue;
    out.push({ contact: getContact(ctx, r.contact_id), role: r.role, main: false });
  }
  return out;
}

/** Puts a person on a deal with a role (the main contact can be given a role this way too). */
export function addDealContact(
  ctx: Ctx,
  dealId: string,
  contactId: string,
  role = 'other',
): DealContact[] {
  const r = parseInput(roleSchema, role, 'role');
  const deal = getDeal(ctx, dealId);
  const contact = getContact(ctx, contactId);
  if (contact.archivedAt !== null) {
    throw new SamError('VALIDATION', 'That contact is archived. Bring them back first.');
  }
  if (roleOf(ctx, dealId, contactId) !== undefined) {
    throw new SamError(
      'CONFLICT',
      'That person is already on this deal. Change their role instead.',
    );
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO deal_contacts (deal_id, contact_id, role, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(dealId, contactId, r, timestamp(ctx));
    recordEvent(ctx, {
      type: 'deal.contact_added',
      dealId,
      contactId,
      ...(deal.companyId === null ? {} : { companyId: deal.companyId }),
      source: 'system',
      properties: { role: r, dealName: deal.name },
    });
  })();
  return dealContacts(ctx, dealId);
}

export function setDealContactRole(
  ctx: Ctx,
  dealId: string,
  contactId: string,
  role: string,
): DealContact[] {
  const r = parseInput(roleSchema, role, 'role');
  getDeal(ctx, dealId);
  if (roleOf(ctx, dealId, contactId) === undefined)
    return addDealContact(ctx, dealId, contactId, r);
  ctx.db
    .prepare('UPDATE deal_contacts SET role = ? WHERE deal_id = ? AND contact_id = ?')
    .run(r, dealId, contactId);
  return dealContacts(ctx, dealId);
}

/** Takes a person off a deal. The main contact is changed on the deal itself instead. */
export function removeDealContact(ctx: Ctx, dealId: string, contactId: string): DealContact[] {
  const deal = getDeal(ctx, dealId);
  if (roleOf(ctx, dealId, contactId) === undefined) {
    if (deal.contactId === contactId) {
      throw new SamError(
        'VALIDATION',
        'This is the main contact. Pick a different main contact on the deal instead.',
      );
    }
    throw notFound('Deal contact', contactId);
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare('DELETE FROM deal_contacts WHERE deal_id = ? AND contact_id = ?')
      .run(dealId, contactId);
    recordEvent(ctx, {
      type: 'deal.contact_removed',
      dealId,
      contactId,
      ...(deal.companyId === null ? {} : { companyId: deal.companyId }),
      source: 'system',
      properties: { dealName: deal.name },
    });
  })();
  return dealContacts(ctx, dealId);
}

/** A person's deals: those where they are the main contact and those they are on with a role. */
export function contactDeals(
  ctx: Ctx,
  contactId: string,
): (Deal & { role: DealRole | null; main: boolean })[] {
  getContact(ctx, contactId);
  const rows = ctx.db
    .prepare(
      `SELECT d.id, d.contact_id = ? AS main, dc.role FROM deals d
       LEFT JOIN deal_contacts dc ON dc.deal_id = d.id AND dc.contact_id = ?
       WHERE d.archived_at IS NULL AND (d.contact_id = ? OR dc.contact_id IS NOT NULL)
       ORDER BY d.id`,
    )
    .all(contactId, contactId, contactId) as {
    id: string;
    main: number | null;
    role: DealRole | null;
  }[];
  return rows.map((r) => ({ ...getDeal(ctx, r.id), role: r.role, main: r.main === 1 }));
}
