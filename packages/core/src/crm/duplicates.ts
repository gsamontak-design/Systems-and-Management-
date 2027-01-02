import { SamError } from '../errors.js';
import { getCompany, isBranchOf, logCompanyChanges, type Company } from './companies.js';
import {
  getContact,
  insertOtherEmail,
  mainEmailLabel,
  LIFECYCLE_STAGES,
  TRACKED_FIELDS,
  type Contact,
  type LifecycleStage,
} from './contacts.js';
import { retargetSuggestions } from '../calls/suggestions.js';
import { moveLinks } from './contactLinks.js';
import { timestamp, type Ctx } from './context.js';
import { calculateFields } from './customFields.js';
import { recordEvent, reassignCompanyEvents, reassignContactEvents } from '../events/events.js';
import { mergeGuests } from '../marketing/gatherings.js';
import { mergePartners } from '../revenue/rewards.js';
import { logChanges, moveHistory } from './history.js';
import { mergedLabels } from './labels.js';
import { normalizeCompanyName, normalizeDomain } from './normalize.js';

export type DuplicateReason = 'same_phone' | 'same_email_alias' | 'same_name_and_company';

export interface DuplicateGroup {
  contactIds: string[];
  reasons: DuplicateReason[];
}

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/**
 * The mailbox an email really reaches: drops a +tag, and for Gmail also dots, so
 * "Jane.Doe+news@googlemail.com" and "janedoe@gmail.com" match.
 */
export function emailIdentity(email: string): string {
  const at = email.lastIndexOf('@');
  let local = email.slice(0, at).split('+', 1)[0] ?? '';
  let domain = email.slice(at + 1);
  if (GMAIL.has(domain)) {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/** Compares the last 10 digits so "+1 415 555 0100" matches "415-555-0100". */
export function phoneIdentity(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

interface Row {
  id: string;
  email: string | null;
  phone: string | null;
  first_name: string | null;
  last_name: string | null;
  company_id: string | null;
}

/**
 * Groups records that share any key (union-find), keeping why they matched. Each record
 * gives its keys as [key, reason] pairs; groups of two or more come back, oldest id first.
 */
function groupMatches<Reason extends string>(
  records: { id: string; keys: [string, Reason][] }[],
): { ids: string[]; reasons: Reason[] }[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(x, root);
    return root;
  };
  const byKey = new Map<string, string>();
  const reasonsFor = new Map<string, Set<Reason>>();
  const link = (id: string, key: string, reason: Reason) => {
    const other = byKey.get(key);
    if (other === undefined) {
      byKey.set(key, id);
      return;
    }
    const a = find(id);
    const b = find(other);
    const root = a < b ? a : b;
    const child = a < b ? b : a;
    parent.set(child, root);
    const merged = new Set([...(reasonsFor.get(a) ?? []), ...(reasonsFor.get(b) ?? []), reason]);
    reasonsFor.set(root, merged);
  };
  for (const r of records) parent.set(r.id, r.id);
  for (const r of records) for (const [key, reason] of r.keys) link(r.id, key, reason);
  const groups = new Map<string, string[]>();
  for (const r of records) {
    const root = find(r.id);
    groups.set(root, [...(groups.get(root) ?? []), r.id]);
  }
  return [...groups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([root, ids]) => ({ ids, reasons: [...(reasonsFor.get(root) ?? [])].sort() }));
}

/** Finds contacts that are probably the same person. Exact email matches can't exist (unique). */
export function findDuplicateContacts(ctx: Ctx): DuplicateGroup[] {
  const rows = ctx.db
    .prepare(
      `SELECT id, email, phone, first_name, last_name, company_id FROM contacts
       WHERE archived_at IS NULL ORDER BY id`,
    )
    .all() as Row[];
  const others = new Map<string, string[]>();
  for (const o of ctx.db.prepare('SELECT contact_id, address FROM contact_emails').all() as {
    contact_id: string;
    address: string;
  }[]) {
    others.set(o.contact_id, [...(others.get(o.contact_id) ?? []), o.address]);
  }
  const records = rows.map((r) => {
    const keys: [string, DuplicateReason][] = [];
    if (r.phone !== null) keys.push([`p:${phoneIdentity(r.phone)}`, 'same_phone']);
    if (r.email !== null) keys.push([`e:${emailIdentity(r.email)}`, 'same_email_alias']);
    for (const other of others.get(r.id) ?? []) {
      keys.push([`e:${emailIdentity(other)}`, 'same_email_alias']);
    }
    if (r.first_name !== null && r.last_name !== null && r.company_id !== null) {
      const name = `${r.first_name} ${r.last_name}`.toLowerCase().replace(/\s+/g, ' ');
      keys.push([`n:${name}|${r.company_id}`, 'same_name_and_company']);
    }
    return { id: r.id, keys };
  });
  return groupMatches(records).map((g) => ({ contactIds: g.ids, reasons: g.reasons }));
}

const rank = (s: LifecycleStage) => (s === 'other' ? -1 : LIFECYCLE_STAGES.indexOf(s));

/** Tables whose rows simply point at a contact (no one-per-contact rule), moved on merge. */
const CONTACT_LINKS = [
  'ai_drafts',
  'promises',
  'night_reads',
  'night_findings',
  'rehearsal_items',
  'cloud_links',
  'identities',
  'discord_people',
  'social_people',
  'mail_conversations',
  'messages',
  'tasks',
  'notes',
  'chats',
  'tickets',
  'survey_responses',
  'bookings',
  'withdrawals',
  'quotes',
  'invoices',
  'recurring_invoices',
  'custom_records',
  'files',
  'assets',
  'projects',
  'service_contracts',
  'written_contracts',
  'signature_requests',
  'recurring_tickets',
  'sales_orders',
  'portal_shares',
  'call_notes',
  'ai_suggestions',
  'portal_uploads',
  'form_files',
  'card_agreements',
  'online_payments',
  'own_survey_answers',
  'e_invoice_buyers',
  'caller_checks',
  'assistant_asks',
  'field_jobs',
  'loyalty_points',
  'shop_orders',
  'shop_baskets',
  'phone_calls',
  'missed_calls',
  'ai_calls',
  'booking_waits',
  'booking_cards',
  'offer_sales',
  'gift_cards',
] as const;

/**
 * Merges `duplicateId` into `primaryId`. The primary keeps its values and fills gaps from
 * the duplicate; the further-along lifecycle stage wins; deals move to the primary. The
 * duplicate is deleted and a snapshot of it is kept in contact_merges.
 */
export function mergeContacts(ctx: Ctx, primaryId: string, duplicateId: string): Contact {
  if (primaryId === duplicateId) {
    throw new SamError('VALIDATION', 'A contact cannot be merged into itself');
  }
  return ctx.db.transaction(() => {
    const p = getContact(ctx, primaryId);
    const d = getContact(ctx, duplicateId);
    const at = timestamp(ctx);
    ctx.db.prepare('UPDATE deals SET contact_id = ? WHERE contact_id = ?').run(p.id, d.id);
    // Deals they were both on keep the primary's role; the duplicate's row goes with it.
    ctx.db
      .prepare('UPDATE OR IGNORE deal_contacts SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    ctx.db
      .prepare('UPDATE OR IGNORE segment_members SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    moveLinks(ctx, d.id, p.id);
    // A "no" to advertising from either of them stays a no.
    ctx.db
      .prepare(
        `UPDATE ad_consents SET agreed = 0 WHERE contact_id = ?
           AND EXISTS (SELECT 1 FROM ad_consents WHERE contact_id = ? AND agreed = 0)`,
      )
      .run(p.id, d.id);
    // One of each per person: the primary keeps theirs.
    for (const table of [
      'ad_consents',
      'age_checks',
      'text_campaign_people',
      'referrals',
      'referral_partners',
      // A sealed client stays sealed, whichever of the two was.
      'sealed_clients',
    ]) {
      ctx.db
        .prepare(`UPDATE OR IGNORE ${table} SET contact_id = ? WHERE contact_id = ?`)
        .run(p.id, d.id);
    }
    ctx.db
      .prepare('UPDATE OR IGNORE dial_people SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    // A no to being called counts for both; what they agreed to only for who agreed.
    ctx.db
      .prepare(
        `UPDATE call_choices SET do_not_call = 1 WHERE contact_id = ? AND EXISTS
           (SELECT 1 FROM call_choices WHERE contact_id = ? AND do_not_call = 1)`,
      )
      .run(p.id, d.id);
    ctx.db
      .prepare('UPDATE OR IGNORE call_choices SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    mergePartners(ctx, d.id, p.id);
    // Where the primary is on the map stays; without a place it takes the duplicate's.
    ctx.db
      .prepare('UPDATE OR IGNORE map_places SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    retargetSuggestions(ctx, 'contact_id', d.id, p.id);
    // Everything else that belongs to the duplicate moves too, so deleting it loses nothing.
    ctx.db.prepare('UPDATE move_records SET record_id = ? WHERE record_id = ?').run(p.id, d.id);
    for (const table of CONTACT_LINKS) {
      ctx.db.prepare(`UPDATE ${table} SET contact_id = ? WHERE contact_id = ?`).run(p.id, d.id);
    }
    ctx.db
      .prepare('UPDATE OR IGNORE caller_questions SET contact_id = ? WHERE contact_id = ?')
      .run(p.id, d.id);
    // Their addresses all stay. Marketing goes where the primary gets it now.
    const duplicateLabel = mainEmailLabel(ctx, d.id);
    ctx.db
      .prepare(
        `UPDATE contact_emails SET contact_id = ?, marketing = CASE WHEN ? THEN 0 ELSE marketing END
         WHERE contact_id = ?`,
      )
      .run(p.id, p.email === null ? 0 : 1, d.id);
    mergeGuests(ctx, d.id, p.id);
    reassignContactEvents(ctx, d.id, p.id);
    moveHistory(ctx, 'contact', d.id, p.id);
    ctx.db
      .prepare(
        `INSERT INTO contact_merges (id, primary_id, merged_id, merged_snapshot, merged_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ctx.newId(), p.id, d.id, JSON.stringify(d), at);
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(d.id);
    ctx.db
      .prepare(
        `UPDATE contacts SET email = ?, first_name = ?, last_name = ?, phone = ?, company_id = ?,
           lifecycle_stage = ?, source = ?, country = ?, region = ?, postcode = ?, custom = ?,
           labels = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        p.email ?? d.email,
        p.firstName ?? d.firstName,
        p.lastName ?? d.lastName,
        p.phone ?? d.phone,
        p.companyId ?? d.companyId,
        rank(d.lifecycleStage) > rank(p.lifecycleStage) ? d.lifecycleStage : p.lifecycleStage,
        p.source ?? d.source,
        ...mergedPlace(p, d),
        JSON.stringify(calculateFields(ctx, 'contact', { ...d.custom, ...p.custom })),
        mergedLabels(p.labels, d.labels),
        at,
        p.id,
      );
    if (d.email !== null) {
      if (p.email === null) {
        ctx.db
          .prepare('UPDATE contacts SET email_label = ? WHERE id = ?')
          .run(duplicateLabel, p.id);
      } else insertOtherEmail(ctx, p.id, d.email, duplicateLabel ?? 'other', at);
    }
    logChanges(ctx, 'contact', p, getContact(ctx, p.id), TRACKED_FIELDS);
    recordEvent(ctx, {
      type: 'contact.merged',
      contactId: p.id,
      source: 'system',
      properties: { mergedId: d.id, mergedEmail: d.email },
    });
    return getContact(ctx, p.id);
  })();
}

type Place = Pick<Contact, 'country' | 'region' | 'postcode'>;
/** One whole address: the primary's, or the duplicate's when the primary has none at all. */
function mergedPlace(p: Place, d: Place): (string | null)[] {
  const from = (p.country ?? p.region ?? p.postcode) === null ? d : p;
  return [from.country, from.region, from.postcode];
}

export interface MergeRecord {
  id: string;
  primaryId: string;
  mergedId: string;
  merged: Contact;
  mergedAt: string;
}

export function contactMergeHistory(ctx: Ctx, primaryId: string): MergeRecord[] {
  const rows = ctx.db
    .prepare('SELECT * FROM contact_merges WHERE primary_id = ? ORDER BY id')
    .all(primaryId) as {
    id: string;
    primary_id: string;
    merged_id: string;
    merged_snapshot: string;
    merged_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    primaryId: r.primary_id,
    mergedId: r.merged_id,
    merged: JSON.parse(r.merged_snapshot) as Contact,
    mergedAt: r.merged_at,
  }));
}

// ---------------------------------------------------------------- Companies

export type CompanyDuplicateReason = 'same_domain' | 'same_name';

export interface CompanyDuplicateGroup {
  companyIds: string[];
  reasons: CompanyDuplicateReason[];
}

/** Finds companies that are probably the same: same website (ignoring www and case) or name. */
export function findDuplicateCompanies(ctx: Ctx): CompanyDuplicateGroup[] {
  const rows = ctx.db
    .prepare('SELECT id, name, domain FROM companies WHERE archived_at IS NULL ORDER BY id')
    .all() as { id: string; name: string; domain: string | null }[];
  const records = rows.map((r) => {
    const keys: [string, CompanyDuplicateReason][] = [];
    if (r.domain !== null) {
      keys.push([`d:${normalizeDomain(r.domain) ?? r.domain.toLowerCase()}`, 'same_domain']);
    }
    const name = normalizeCompanyName(r.name);
    if (name !== '') keys.push([`n:${name}`, 'same_name']);
    return { id: r.id, keys };
  });
  return groupMatches(records).map((g) => ({ companyIds: g.ids, reasons: g.reasons }));
}

/** Every table that points at a company with a company_id column. */
const COMPANY_LINKS = [
  'cloud_links',
  'contacts',
  'deals',
  'tickets',
  'tasks',
  'notes',
  'quotes',
  'invoices',
  'custom_records',
  'files',
  'assets',
  'time_entries',
  'hour_blocks',
  'e_invoice_buyers',
  'projects',
  'service_contracts',
  'written_contracts',
  'expenses',
  'recurring_tickets',
  'sales_orders',
  'call_notes',
  'ai_suggestions',
  'field_jobs',
  'company_prospects',
] as const;

/**
 * Merges `duplicateId` into `primaryId`: its people, deals, tickets, tasks, notes, quotes,
 * invoices, records, time, prepaid hours, branches and timeline move to the primary, which fills its empty fields
 * from the duplicate. The duplicate is archived (not deleted) and the merge is recorded.
 */
export function mergeCompanies(ctx: Ctx, primaryId: string, duplicateId: string): Company {
  if (primaryId === duplicateId) {
    throw new SamError('VALIDATION', 'A company cannot be merged into itself');
  }
  return ctx.db.transaction(() => {
    const p = getCompany(ctx, primaryId);
    const d = getCompany(ctx, duplicateId);
    if (isBranchOf(ctx, p.id, d.id)) {
      throw new SamError('VALIDATION', 'A company cannot be merged into one of its own branches');
    }
    if (p.archivedAt !== null) {
      throw new SamError('VALIDATION', `${p.name} is archived. Bring it back before merging.`);
    }
    const at = timestamp(ctx);
    retargetSuggestions(ctx, 'company_id', d.id, p.id);
    for (const table of COMPANY_LINKS) {
      ctx.db.prepare(`UPDATE ${table} SET company_id = ? WHERE company_id = ?`).run(p.id, d.id);
    }
    ctx.db.prepare('UPDATE companies SET parent_id = ? WHERE parent_id = ?').run(p.id, d.id);
    for (const table of ['map_places', 'company_facts', 'company_watches', 'sealed_clients']) {
      ctx.db
        .prepare(`UPDATE OR IGNORE ${table} SET company_id = ? WHERE company_id = ?`)
        .run(p.id, d.id);
    }
    reassignCompanyEvents(ctx, d.id, p.id);
    moveHistory(ctx, 'company', d.id, p.id);
    // The duplicate gives up its domain (domains are unique) so the primary can take it.
    ctx.db
      .prepare(
        'UPDATE companies SET domain = NULL, parent_id = NULL, archived_at = coalesce(archived_at, ?), updated_at = ? WHERE id = ?',
      )
      .run(at, at, d.id);
    const parentId =
      p.parentId ?? (d.parentId !== null && !isBranchOf(ctx, d.parentId, p.id) ? d.parentId : null);
    ctx.db
      .prepare(
        `UPDATE companies SET domain = ?, industry = ?, owner_id = ?, parent_id = ?, country = ?,
           region = ?, postcode = ?, employees = ?, price_list_id = ?, custom = ?,
           labels = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        p.domain ?? d.domain,
        p.industry ?? d.industry,
        p.ownerId ?? d.ownerId,
        parentId,
        ...mergedPlace(p, d),
        p.employees ?? d.employees,
        p.priceListId ?? d.priceListId,
        JSON.stringify(calculateFields(ctx, 'company', { ...d.custom, ...p.custom })),
        mergedLabels(p.labels, d.labels),
        at,
        p.id,
      );
    logCompanyChanges(ctx, p);
    recordEvent(ctx, {
      type: 'company.merged',
      companyId: p.id,
      source: 'system',
      properties: { mergedId: d.id, mergedName: d.name, mergedDomain: d.domain },
    });
    return getCompany(ctx, p.id);
  })();
}
