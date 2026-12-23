import { z } from 'zod';
import { getContact, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import {
  currencyInput,
  defaultCurrency,
  formatMoney,
  moneyInput,
  percentInput,
  toBasisPoints,
  toCents,
} from './money.js';
import { addReward } from './rewards.js';

/**
 * Partners (customers or affiliates) who bring people in. Each has a code for their link; a
 * new person who fills in a form through it counts for them, once. The reward is earned when
 * that person has paid, and taken back when the money goes back. SAM keeps the list of what
 * is owed; it never moves money.
 */
export interface ReferralPartner {
  id: string;
  contactId: string | null;
  name: string;
  code: string;
  reward: 'percent' | 'fixed';
  /** Percent (10 = 10%) or an amount of money. */
  value: number;
  everySale: boolean;
  active: boolean;
  people: number;
  /** Still to be paid, for each currency. */
  owed: { currency: string; cents: number }[];
  createdAt: string;
}

const NAME = (c: string) =>
  `coalesce(nullif(trim(coalesce(${c}.first_name, '') || ' ' || coalesce(${c}.last_name, '')), ''),
     ${c}.email, ${c}.phone, 'Someone who was erased')`;

interface Row {
  id: string;
  contact_id: string | null;
  name: string;
  code: string;
  reward: 'percent' | 'fixed';
  value: number;
  every_sale: number;
  active: number;
  people: number;
  created_at: string;
}

const SELECT = `SELECT p.*, ${NAME('c')} AS name,
    (SELECT count(*) FROM referrals r WHERE r.partner_id = p.id) AS people
  FROM referral_partners p LEFT JOIN contacts c ON c.id = p.contact_id`;

const owedTo = (ctx: Ctx, partnerId: string) =>
  ctx.db
    .prepare(
      `SELECT currency, sum(amount_cents) AS cents FROM referral_rewards WHERE partner_id = ?
       GROUP BY currency HAVING cents <> 0 ORDER BY currency`,
    )
    .all(partnerId) as { currency: string; cents: number }[];

const fromRow = (ctx: Ctx, r: Row): ReferralPartner => ({
  id: r.id,
  contactId: r.contact_id,
  name: r.name,
  code: r.code,
  reward: r.reward,
  value: r.value / 100,
  everySale: r.every_sale === 1,
  active: r.active === 1,
  people: r.people,
  owed: owedTo(ctx, r.id),
  createdAt: r.created_at,
});

export function getPartner(ctx: Ctx, id: string): ReferralPartner {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Partner', id);
  return fromRow(ctx, row);
}

export function listPartners(ctx: Ctx): ReferralPartner[] {
  return (
    ctx.db.prepare(`${SELECT} ORDER BY p.active DESC, name, p.id LIMIT 500`).all() as Row[]
  ).map((r) => fromRow(ctx, r));
}

const code = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'use 3 to 40 letters, numbers and dashes');

const terms = {
  reward: z.enum(['percent', 'fixed']),
  value: z.number().positive('must be more than 0'),
  /** A percentage of every sale, not only the first one. */
  everySale: z.boolean(),
};
const partnerSchema = z
  .object({ contactId: z.string().min(1), code: code.optional(), ...terms })
  .strict();
const patchSchema = z
  .object({ ...terms, code, active: z.boolean() })
  .partial()
  .strict();

function checkTerms(t: { reward: 'percent' | 'fixed'; value: number; everySale: boolean }): number {
  if (t.reward === 'percent') return toBasisPoints(parseInput(percentInput, t.value, 'percentage'));
  if (t.everySale) {
    throw new SamError('VALIDATION', 'A fixed reward is for the first sale only');
  }
  return toCents(parseInput(moneyInput, t.value, 'amount'));
}

function freeCode(ctx: Ctx, wanted: string): string {
  const taken = ctx.db.prepare('SELECT 1 FROM referral_partners WHERE code = ?');
  let candidate = wanted;
  for (let n = 2; taken.get(candidate) !== undefined; n++) candidate = `${wanted}-${String(n)}`;
  return candidate;
}

export function createPartner(ctx: Ctx, input: z.input<typeof partnerSchema>): ReferralPartner {
  const v = parseInput(partnerSchema, input, 'partner');
  const contact = getContact(ctx, v.contactId);
  if (
    ctx.db.prepare('SELECT 1 FROM referral_partners WHERE contact_id = ?').get(contact.id) !==
    undefined
  ) {
    throw new SamError('CONFLICT', 'This contact is a partner already');
  }
  if (v.code !== undefined && freeCode(ctx, v.code) !== v.code) {
    throw new SamError('CONFLICT', `The code "${v.code}" is taken`);
  }
  const fromName = [contact.firstName, contact.lastName]
    .filter((n) => n !== null)
    .join('-')
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO referral_partners (id, contact_id, code, reward, value, every_sale, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      contact.id,
      v.code ??
        freeCode(ctx, fromName.length < 3 ? `friend-${id.slice(-6).toLowerCase()}` : fromName),
      v.reward,
      checkTerms(v),
      Number(v.everySale),
      timestamp(ctx),
    );
  return getPartner(ctx, id);
}

/** New terms count for people brought in from now on. */
export function updatePartner(
  ctx: Ctx,
  id: string,
  patch: z.input<typeof patchSchema>,
): ReferralPartner {
  const v = parseInput(patchSchema, patch, 'partner');
  const old = getPartner(ctx, id);
  const p = {
    code: v.code ?? old.code,
    reward: v.reward ?? old.reward,
    value: v.value ?? old.value,
    everySale: v.everySale ?? old.everySale,
    active: v.active ?? old.active,
  };
  const other = ctx.db
    .prepare('SELECT 1 FROM referral_partners WHERE code = ? AND id <> ?')
    .get(p.code, id);
  if (other !== undefined) throw new SamError('CONFLICT', `The code "${p.code}" is taken`);
  ctx.db
    .prepare(
      'UPDATE referral_partners SET code = ?, reward = ?, value = ?, every_sale = ?, active = ? WHERE id = ?',
    )
    .run(p.code, p.reward, checkTerms(p), Number(p.everySale), Number(p.active), id);
  return getPartner(ctx, id);
}

/** Why this person can't count for this partner, or null. */
function notReferred(ctx: Ctx, partner: ReferralPartner, contact: Contact): string | null {
  if (!partner.active || partner.contactId === null) return 'This partner is switched off';
  const by = getContact(ctx, partner.contactId);
  if (
    by.id === contact.id ||
    (by.phone !== null && by.phone === contact.phone) ||
    (by.companyId !== null && by.companyId === contact.companyId)
  ) {
    return 'Partners can’t bring in themselves or their own company';
  }
  const q = (sql: string, ...args: string[]) => ctx.db.prepare(sql).get(...args) !== undefined;
  if (q('SELECT 1 FROM referrals WHERE contact_id = ?', contact.id)) {
    return 'Someone brought this person in already';
  }
  if (
    q(
      `SELECT 1 FROM referrals r JOIN referral_partners p ON p.id = r.partner_id
       WHERE r.contact_id = ? AND p.contact_id = ?`,
      by.id,
      contact.id,
    )
  ) {
    return 'This person brought in the partner, so it can’t also be the other way round';
  }
  if (
    q("SELECT 1 FROM invoices WHERE contact_id = ? AND status = 'paid'", contact.id) ||
    q(
      `SELECT 1 FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.contact_id = ? AND s.outcome = 'won'`,
      contact.id,
    )
  ) {
    return 'This person was a customer before';
  }
  return null;
}

/** Notes that a partner brought someone in, on the partner's terms of today. */
export function addReferral(
  ctx: Ctx,
  partnerId: string,
  contactId: string,
  source = 'Added by hand',
): void {
  const partner = getPartner(ctx, partnerId);
  const contact = getContact(ctx, contactId);
  const problem = notReferred(ctx, partner, contact);
  if (problem !== null) throw new SamError('CONFLICT', problem);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO referrals (id, contact_id, partner_id, reward, value, every_sale, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.newId(),
        contactId,
        partnerId,
        partner.reward,
        Math.round(partner.value * 100),
        Number(partner.everySale),
        source,
        timestamp(ctx),
      );
    recordEvent(ctx, {
      type: 'referral.added',
      contactId,
      source: 'system',
      properties: { code: partner.code },
    });
  })();
}

/**
 * A new person who filled in a form through a partner's link (utm_medium=referral, the code in
 * utm_content). Whatever is wrong with the code, the form itself is saved.
 */
export function referralFromForm(
  ctx: Ctx,
  contactId: string,
  utm: Record<string, string> | undefined,
  formName: string,
): boolean {
  if (utm?.medium !== 'referral' || utm.content === undefined) return false;
  const id = ctx.db
    .prepare('SELECT id FROM referral_partners WHERE code = ?')
    .pluck()
    .get(utm.content) as string | undefined;
  if (id === undefined) return false;
  if (notReferred(ctx, getPartner(ctx, id), getContact(ctx, contactId)) !== null) return false;
  addReferral(ctx, id, contactId, `Their link, form "${formName}"`);
  return true;
}

/** Takes a mistaken referral back, unless it earned something. */
export function removeReferral(ctx: Ctx, contactId: string): void {
  const earned = ctx.db
    .prepare(
      `SELECT 1 FROM referral_rewards w JOIN invoices i ON i.id = w.invoice_id
       WHERE i.contact_id = ? LIMIT 1`,
    )
    .get(contactId);
  if (earned !== undefined) {
    throw new SamError('CONFLICT', 'A reward was earned with this person already, so it stays');
  }
  ctx.db.prepare('DELETE FROM referrals WHERE contact_id = ?').run(contactId);
}

const payoutSchema = z
  .object({
    amount: moneyInput.refine((n) => n > 0, 'must be more than 0'),
    currency: currencyInput.optional(),
    note: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

/** Notes that a partner was paid (outside SAM). */
export function recordPayout(
  ctx: Ctx,
  partnerId: string,
  input: z.input<typeof payoutSchema>,
): ReferralPartner {
  const v = parseInput(payoutSchema, input, 'payment to a partner');
  const currency = v.currency ?? defaultCurrency(ctx);
  const cents = toCents(v.amount);
  const owed = getPartner(ctx, partnerId).owed.find((o) => o.currency === currency)?.cents ?? 0;
  if (cents > owed) {
    throw new SamError(
      'VALIDATION',
      `Only ${formatMoney(Math.max(0, owed), currency)} is owed to this partner`,
    );
  }
  addReward(ctx, {
    partnerId,
    kind: 'paid_out',
    amountCents: -cents,
    currency,
    ...(v.note === undefined ? {} : { note: v.note }),
  });
  return getPartner(ctx, partnerId);
}

/** A partner with the people they brought in and every change of what they are owed. */
export function partnerDetails(ctx: Ctx, id: string) {
  return {
    partner: getPartner(ctx, id),
    people: ctx.db
      .prepare(
        `SELECT r.contact_id AS contactId, ${NAME('c')} AS name, r.source, r.created_at AS createdAt
         FROM referrals r JOIN contacts c ON c.id = r.contact_id WHERE r.partner_id = ?
         ORDER BY r.created_at DESC, r.id DESC LIMIT 200`,
      )
      .all(id) as { contactId: string; name: string; source: string; createdAt: string }[],
    rewards: ctx.db
      .prepare(
        `SELECT w.id, w.kind, w.amount_cents AS amountCents, w.currency, w.note,
           w.recorded_by AS recordedBy, w.created_at AS createdAt, w.invoice_id AS invoiceId,
           CASE WHEN i.number IS NULL THEN NULL ELSE 'INV-' || i.number END AS invoice
         FROM referral_rewards w LEFT JOIN invoices i ON i.id = w.invoice_id
         WHERE w.partner_id = ? ORDER BY w.id DESC LIMIT 200`,
      )
      .all(id) as {
      id: string;
      kind: 'earned' | 'taken_back' | 'paid_out';
      amountCents: number;
      currency: string;
      note: string | null;
      recordedBy: string | null;
      createdAt: string;
      invoiceId: string | null;
      invoice: string | null;
    }[],
  };
}
