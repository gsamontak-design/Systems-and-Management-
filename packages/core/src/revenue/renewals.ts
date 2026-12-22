import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { createDeal, getDeal } from '../crm/deals.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { getContract } from '../service/contracts.js';
import { addDays, businessDate, businessToday } from './documents.js';
import { periodDate } from './recurring.js';

/**
 * Repeat and renewal deals. When a deal is won, or before a service contract ends, SAM makes the
 * next deal by itself on the chosen day, once.
 */
export type RenewalOwner = { dealId: string } | { contractId: string };

export interface Renewal {
  id: string;
  dealId: string | null;
  contractId: string | null;
  /** The deal or contract it follows. */
  name: string;
  customer: string | null;
  /** So many months after the deal is won, and then again for the deal it makes. */
  months: number | null;
  /** Or once, on this day. */
  onDate: string | null;
  /** For a contract: so many days before it ends. */
  daysBefore: number | null;
  /** waiting: nothing to go by yet. stopped: the deal was lost or archived. */
  status: 'waiting' | 'planned' | 'made' | 'stopped';
  /** The day the next deal is made; null while waiting or stopped. */
  makeOn: string | null;
  madeDeal: { id: string; name: string } | null;
}

interface Row {
  id: string;
  deal_id: string | null;
  contract_id: string | null;
  months: number | null;
  on_date: string | null;
  days_before: number | null;
  made_for: string | null;
  made_deal_id: string | null;
  made_name: string | null;
  deal_name: string | null;
  outcome: string | null;
  closed_at: string | null;
  archived_at: string | null;
  contract_name: string | null;
  ends_on: string | null;
  customer: string | null;
}

const SELECT = `SELECT r.*, m.name AS made_name, d.name AS deal_name, s.outcome, d.closed_at, d.archived_at,
    k.name AS contract_name, k.ends_on,
    coalesce(co.name, nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS customer
  FROM deal_renewals r LEFT JOIN deals d ON d.id = r.deal_id
  LEFT JOIN pipeline_stages s ON s.id = d.stage_id
  LEFT JOIN service_contracts k ON k.id = r.contract_id
  LEFT JOIN deals m ON m.id = r.made_deal_id
  LEFT JOIN companies co ON co.id = coalesce(d.company_id, k.company_id)
  LEFT JOIN contacts c ON c.id = coalesce(d.contact_id, k.contact_id)`;

/** The day the next deal is due, when that is known. */
function dueOn(ctx: Ctx, r: Row): string | null {
  if (r.contract_id !== null) {
    return r.ends_on === null ? null : addDays(r.ends_on, -(r.days_before ?? 0));
  }
  if (r.outcome !== 'won' || r.closed_at === null) return null;
  const won = businessDate(ctx, new Date(r.closed_at));
  return r.on_date ?? periodDate(won, 'month', r.months ?? 1, 1);
}

/** Made already: a deal once, a contract once for each end date (it may be extended). */
const made = (r: Row) =>
  r.made_for !== null && (r.contract_id === null || r.made_for === r.ends_on);

const fromRow = (ctx: Ctx, r: Row): Renewal => {
  const due = dueOn(ctx, r);
  const stopped = r.deal_id !== null && (r.outcome === 'lost' || r.archived_at !== null);
  const status = made(r) ? 'made' : stopped ? 'stopped' : due === null ? 'waiting' : 'planned';
  return {
    id: r.id,
    dealId: r.deal_id,
    contractId: r.contract_id,
    name: r.deal_name ?? r.contract_name ?? '',
    customer: r.customer,
    months: r.months,
    onDate: r.on_date,
    daysBefore: r.days_before,
    status,
    makeOn: status === 'planned' || status === 'made' ? due : null,
    madeDeal: r.made_deal_id === null ? null : { id: r.made_deal_id, name: r.made_name ?? '' },
  };
};

const where = (owner: RenewalOwner): [string, string] =>
  'dealId' in owner ? ['deal_id', owner.dealId] : ['contract_id', owner.contractId];

export function getRenewal(ctx: Ctx, owner: RenewalOwner): Renewal | null {
  const [column, id] = where(owner);
  const row = ctx.db.prepare(`${SELECT} WHERE r.${column} = ?`).get(id) as Row | undefined;
  return row === undefined ? null : fromRow(ctx, row);
}

/** Every repeat and renewal: the next to be made first, the finished ones last. */
export function listRenewals(ctx: Ctx): Renewal[] {
  const order = { planned: 0, waiting: 1, made: 2, stopped: 3 };
  return (ctx.db.prepare(SELECT).all() as Row[])
    .map((r) => fromRow(ctx, r))
    .sort(
      (a, b) =>
        order[a.status] - order[b.status] ||
        (a.makeOn ?? '').localeCompare(b.makeOn ?? '') ||
        a.name.localeCompare(b.name),
    );
}

const dealSchema = z.union([
  z.object({ months: z.number().int().min(1).max(120) }).strict(),
  z.object({ onDate: z.iso.date() }).strict(),
]);
const contractSchema = z.object({ daysBefore: z.number().int().min(0).max(365) }).strict();
export type RenewalInput = z.input<typeof dealSchema> | z.input<typeof contractSchema>;

/** Sets when the next deal is made; null turns it off. */
export function saveRenewal(
  ctx: Ctx,
  owner: RenewalOwner,
  input: RenewalInput | null,
): Renewal | null {
  const [column, id] = where(owner);
  if ('dealId' in owner) getDeal(ctx, id);
  else getContract(ctx, id);
  if (input === null) {
    ctx.db.prepare(`DELETE FROM deal_renewals WHERE ${column} = ?`).run(id);
    return null;
  }
  const v: { months?: number; onDate?: string; daysBefore?: number } =
    'dealId' in owner
      ? parseInput(dealSchema, input, 'repeat')
      : parseInput(contractSchema, input, 'renewal');
  const before = getRenewal(ctx, owner);
  if ('dealId' in owner && before?.status === 'made') {
    throw new SamError('CONFLICT', 'The next deal was already made; set the repeat on that one');
  }
  if (v.onDate !== undefined && v.onDate < businessToday(ctx)) {
    throw new SamError('VALIDATION', 'Choose a day that is not in the past');
  }
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO deal_renewals (id, ${column}, months, on_date, days_before, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(${column}) DO UPDATE SET months = excluded.months,
         on_date = excluded.on_date, days_before = excluded.days_before, updated_at = excluded.updated_at`,
    )
    .run(ctx.newId(), id, v.months ?? null, v.onDate ?? null, v.daysBefore ?? null, now, now);
  return getRenewal(ctx, owner);
}

/** Makes one next deal, copying what the last one had. */
function make(ctx: Ctx, r: Row): void {
  const due = dueOn(ctx, r) ?? businessToday(ctx);
  ctx.db.transaction(() => {
    let next;
    if (r.deal_id !== null) {
      const d = getDeal(ctx, r.deal_id);
      next = createDeal(ctx, {
        name: d.name,
        pipelineId: d.pipelineId,
        amount: d.amountCents === null ? null : d.amountCents / 100,
        currency: d.currency,
        contactId: d.contactId,
        companyId: d.companyId,
        ownerId: d.ownerId,
        closeDate: due < businessToday(ctx) ? businessToday(ctx) : due,
        custom: d.custom,
      });
      // It repeats: the next deal gets the same rule, for when it is won too.
      if (r.months !== null) saveRenewal(ctx, { dealId: next.id }, { months: r.months });
    } else {
      const k = getContract(ctx, r.contract_id ?? '');
      next = createDeal(ctx, {
        name: `Renew ${k.name}`,
        contactId: k.contactId,
        companyId: k.companyId,
        closeDate: k.endsOn,
      });
    }
    ctx.db
      .prepare(
        'UPDATE deal_renewals SET made_for = ?, made_deal_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(r.contract_id === null ? due : r.ends_on, next.id, timestamp(ctx), r.id);
    recordEvent(ctx, {
      type: 'deal.renewed',
      dealId: next.id,
      ...(next.contactId === null ? {} : { contactId: next.contactId }),
      ...(next.companyId === null ? {} : { companyId: next.companyId }),
      source: 'system',
      properties: { dealId: next.id, name: next.name, after: r.deal_name ?? r.contract_name },
    });
  })();
}

/** Makes the next deals that are due. Returns how many. Run it hourly. */
export function makeRenewalDeals(ctx: Ctx): number {
  const today = businessToday(ctx);
  let count = 0;
  const problems: string[] = [];
  for (const row of ctx.db.prepare(SELECT).all() as Row[]) {
    const r = fromRow(ctx, row);
    if (r.status !== 'planned' || r.makeOn === null || r.makeOn > today) continue;
    try {
      make(ctx, row);
      count += 1;
    } catch (error) {
      // One that can't be made (say, a field is now required) must not hold up the others.
      problems.push(`${r.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length > 0) {
    throw new SamError('CONFLICT', `Could not make the next deal for ${problems.join('; ')}`);
  }
  return count;
}

/** Makes the next deal now instead of waiting for its day. */
export function makeRenewalNow(ctx: Ctx, id: string): Renewal {
  const read = () => ctx.db.prepare(`${SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
  const row = read();
  if (row === undefined) throw notFound('Renewal', id);
  if (fromRow(ctx, row).status === 'planned') make(ctx, row);
  return fromRow(ctx, read() ?? row);
}
