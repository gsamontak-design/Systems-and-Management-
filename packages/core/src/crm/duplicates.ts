import { SamError } from '../errors.js';
import { getContact, LIFECYCLE_STAGES, type Contact, type LifecycleStage } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { recordEvent, reassignContactEvents } from '../events/events.js';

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

/** Finds contacts that are probably the same person. Exact email matches can't exist (unique). */
export function findDuplicateContacts(ctx: Ctx): DuplicateGroup[] {
  const rows = ctx.db
    .prepare(
      `SELECT id, email, phone, first_name, last_name, company_id FROM contacts
       WHERE archived_at IS NULL ORDER BY id`,
    )
    .all() as Row[];
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(x, root);
    return root;
  };
  const byKey = new Map<string, string>();
  const reasonsFor = new Map<string, Set<DuplicateReason>>();
  const link = (id: string, key: string, reason: DuplicateReason) => {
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
  for (const r of rows) parent.set(r.id, r.id);
  for (const r of rows) {
    if (r.phone !== null) link(r.id, `p:${phoneIdentity(r.phone)}`, 'same_phone');
    if (r.email !== null) link(r.id, `e:${emailIdentity(r.email)}`, 'same_email_alias');
    if (r.first_name !== null && r.last_name !== null && r.company_id !== null) {
      const name = `${r.first_name} ${r.last_name}`.toLowerCase().replace(/\s+/g, ' ');
      link(r.id, `n:${name}|${r.company_id}`, 'same_name_and_company');
    }
  }
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const root = find(r.id);
    groups.set(root, [...(groups.get(root) ?? []), r.id]);
  }
  return [...groups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([root, ids]) => ({ contactIds: ids, reasons: [...(reasonsFor.get(root) ?? [])].sort() }));
}

const rank = (s: LifecycleStage) => (s === 'other' ? -1 : LIFECYCLE_STAGES.indexOf(s));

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
    reassignContactEvents(ctx, d.id, p.id);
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
           lifecycle_stage = ?, source = ?, custom = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        p.email ?? d.email,
        p.firstName ?? d.firstName,
        p.lastName ?? d.lastName,
        p.phone ?? d.phone,
        p.companyId ?? d.companyId,
        rank(d.lifecycleStage) > rank(p.lifecycleStage) ? d.lifecycleStage : p.lifecycleStage,
        p.source ?? d.source,
        JSON.stringify({ ...d.custom, ...p.custom }),
        at,
        p.id,
      );
    recordEvent(ctx, {
      type: 'contact.merged',
      contactId: p.id,
      source: 'system',
      properties: { mergedId: d.id, mergedEmail: d.email },
    });
    return getContact(ctx, p.id);
  })();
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
