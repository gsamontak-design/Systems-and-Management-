import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { allDealSplits, shareOfCents } from '../crm/dealSplits.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { listRoles } from '../team/roles.js';
import { csvCell } from '../util/csv.js';
import { tieredCommission } from '../util/tieredCommission.js';
import { convertCents, DEAL_DAY, toHomeCents } from './currency.js';
import { businessDate } from './documents.js';
import { invoiceLabel } from './invoices.js';
import { defaultCurrency } from './money.js';
import { getProduct } from './products.js';
import { quoteLabel } from './quotes.js';

/**
 * Commission: what each seller earns from won deals or from money that came in. It is worked
 * out from the rules, deals, payments and refunds each time, never stored, so it always follows
 * them. (So a rule that changes also changes past months: end it and add a new one instead.)
 *
 * - Amounts are before tax and in the home currency, at the rate of the day of the sale.
 * - A deal's credit split shares its commission. An invoice without a deal counts for whoever
 *   looks after the customer.
 * - Of the rules of one kind that fit, one counts for each product line: for a product before
 *   for everything, for a person before a role before everyone, then the newest.
 * - Tiers are bands within a month, like tax. Each line is rounded to a whole cent.
 * - A refund takes back, in the month it is paid out, what the refunded part had earned.
 */
export type CommissionBasis = 'won_deals' | 'paid_invoices';

export interface CommissionTier {
  fromCents: number;
  rateBp: number;
}
export interface CommissionRule {
  id: string;
  name: string;
  /** For one person, for a role, or (both null) for everyone. */
  userId: string | null;
  roleId: string | null;
  /** "Ann", "Staff" or "Everyone". */
  who: string;
  productId: string | null;
  productName: string | null;
  basis: CommissionBasis;
  /** In hundredths of a percent, or null for a fixed amount for each deal or invoice. */
  rateBp: number | null;
  fixedCents: number | null;
  tiers: CommissionTier[];
  startsOn: string;
  endsOn: string | null;
}

const money = z.number().min(0).max(1e10);
const percent = z.number().min(0).max(100);
const ruleSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    userId: z.string().min(1).nullable().default(null),
    roleId: z.string().min(1).nullable().default(null),
    productId: z.string().min(1).nullable().default(null),
    basis: z.enum(['won_deals', 'paid_invoices']),
    percent: percent.nullable().default(null),
    /** For each deal or invoice, in the home currency. */
    fixed: money.nullable().default(null),
    tiers: z
      .array(z.object({ from: money.positive(), percent }).strict())
      .max(10)
      .default([]),
    startsOn: z.iso.date(),
    endsOn: z.iso.date().nullable().default(null),
  })
  .strict()
  .refine((r) => r.userId === null || r.roleId === null, 'choose a person or a role, not both')
  .refine((r) => (r.percent === null) !== (r.fixed === null), 'give a percentage or an amount')
  .refine((r) => r.tiers.length === 0 || r.percent !== null, 'only a percentage can have tiers')
  .refine(
    (r) => new Set(r.tiers.map((t) => t.from)).size === r.tiers.length,
    'a tier is there twice',
  )
  .refine((r) => r.endsOn === null || r.endsOn >= r.startsOn, 'it can not end before it starts');
export type CommissionRuleInput = z.input<typeof ruleSchema>;

interface RuleRow {
  id: string;
  name: string;
  user_id: string | null;
  user_name: string | null;
  role_id: string | null;
  product_id: string | null;
  product_name: string | null;
  basis: CommissionBasis;
  rate_bp: number | null;
  fixed_cents: number | null;
  tiers: string;
  starts_on: string;
  ends_on: string | null;
}

export function listCommissionRules(ctx: Ctx): CommissionRule[] {
  const roles = new Map(listRoles(ctx).map((r) => [r.id, r.name]));
  const rows = ctx.db
    .prepare(
      `SELECT r.*, u.name AS user_name, p.name AS product_name FROM commission_rules r
       LEFT JOIN users u ON u.id = r.user_id LEFT JOIN products p ON p.id = r.product_id
       ORDER BY r.starts_on DESC, r.created_at DESC, r.id DESC`,
    )
    .all() as RuleRow[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    userId: r.user_id,
    roleId: r.role_id,
    who:
      r.user_name ?? (r.role_id === null ? 'Everyone' : (roles.get(r.role_id) ?? 'A deleted role')),
    productId: r.product_id,
    productName: r.product_name,
    basis: r.basis,
    rateBp: r.rate_bp,
    fixedCents: r.fixed_cents,
    tiers: JSON.parse(r.tiers) as CommissionTier[],
    startsOn: r.starts_on,
    endsOn: r.ends_on,
  }));
}

/** Adds a rule (no id) or changes one. */
export function saveCommissionRule(
  ctx: Ctx,
  input: CommissionRuleInput,
  id?: string,
): CommissionRule {
  const v = parseInput(ruleSchema, input, 'commission rule');
  if (id !== undefined && !listCommissionRules(ctx).some((r) => r.id === id)) {
    throw notFound('Commission rule', id);
  }
  if (
    v.userId !== null &&
    ctx.db.prepare('SELECT 1 FROM users WHERE id = ?').get(v.userId) === undefined
  ) {
    throw notFound('Team member', v.userId);
  }
  if (v.roleId !== null && !listRoles(ctx).some((r) => r.id === v.roleId)) {
    throw notFound('Role', v.roleId);
  }
  if (v.productId !== null) getProduct(ctx, v.productId);
  const key = id ?? ctx.newId();
  const at = timestamp(ctx);
  const bp = (p: number) => Math.round(p * 100);
  ctx.db
    .prepare(
      `INSERT INTO commission_rules (id, name, user_id, role_id, product_id, basis, rate_bp, fixed_cents,
         tiers, starts_on, ends_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, user_id = excluded.user_id,
         role_id = excluded.role_id, product_id = excluded.product_id, basis = excluded.basis,
         rate_bp = excluded.rate_bp, fixed_cents = excluded.fixed_cents, tiers = excluded.tiers,
         starts_on = excluded.starts_on, ends_on = excluded.ends_on, updated_at = excluded.updated_at`,
    )
    .run(
      key,
      v.name,
      v.userId,
      v.roleId,
      v.productId,
      v.basis,
      v.percent === null ? null : bp(v.percent),
      v.fixed === null ? null : Math.round(v.fixed * 100),
      JSON.stringify(
        v.tiers
          .map((t) => ({ fromCents: Math.round(t.from * 100), rateBp: bp(t.percent) }))
          .sort((a, b) => a.fromCents - b.fromCents),
      ),
      v.startsOn,
      v.endsOn,
      at,
      at,
    );
  audit(ctx, {
    action: id === undefined ? 'commission.rule_added' : 'commission.rule_changed',
    objectType: 'commission_rule',
    objectId: key,
    summary: `${id === undefined ? 'Added' : 'Changed'} the commission rule “${v.name}”`,
  });
  const saved = listCommissionRules(ctx).find((r) => r.id === key);
  if (saved === undefined) throw notFound('Commission rule', key);
  return saved;
}

export function deleteCommissionRule(ctx: Ctx, id: string): void {
  const rule = listCommissionRules(ctx).find((r) => r.id === id);
  if (rule === undefined) throw notFound('Commission rule', id);
  ctx.db.prepare('DELETE FROM commission_rules WHERE id = ?').run(id);
  audit(ctx, {
    action: 'commission.rule_deleted',
    objectType: 'commission_rule',
    objectId: id,
    summary: `Deleted the commission rule “${rule.name}”`,
  });
}

// ---------------------------------------------------------------- Who may see everyone's

const VIEWERS = 'commission_viewers';

/** People who see everyone's commission besides admins and owners. */
export function commissionViewers(ctx: Ctx): string[] {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(VIEWERS) as
    { value: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.value) as string[]);
}

export function setCommissionViewers(ctx: Ctx, userIds: string[]): string[] {
  const ids = [...new Set(parseInput(z.array(z.string().min(1)).max(500), userIds, 'people'))];
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(VIEWERS, JSON.stringify(ids));
  audit(ctx, {
    action: 'commission.viewers_changed',
    summary: `Changed who sees everyone's commission (${String(ids.length)} people)`,
  });
  return ids;
}

// ---------------------------------------------------------------- Working it out

interface Part {
  productId: string | null;
  cents: number;
}
/** Money that came in or went back: how much of a sale counted before and counts now. */
interface Step {
  day: string;
  /** The day of the sale or payment it belongs to: decides the rule, the rate and the tier. */
  origin: string;
  kind: 'won' | 'paid' | 'refund';
  before: number;
  after: number;
}
interface Sale {
  basis: CommissionBasis;
  id: string;
  dealId: string | null;
  invoiceId: string | null;
  label: string;
  currency: string;
  /** What the steps count towards. */
  total: number;
  parts: Part[];
  shares: { userId: string; percent: number }[];
  steps: Step[];
}

export interface CommissionLine {
  userId: string;
  day: string;
  month: string;
  kind: Step['kind'];
  dealId: string | null;
  invoiceId: string | null;
  label: string;
  rule: string;
  /** This person's part of the amount before tax, in the home currency. */
  baseCents: number;
  cents: number;
}
export interface CommissionReport {
  currency: string;
  months: string[];
  people: { userId: string; name: string; byMonth: number[]; totalCents: number }[];
  /** Newest first. */
  lines: CommissionLine[];
  /** Sales left out because their currency has no exchange rate. */
  unconverted: number;
}

const partsOf = (lines: { product_id: string | null; net_cents: number }[]): Part[] => {
  const by = new Map<string | null, number>();
  for (const l of lines) by.set(l.product_id, (by.get(l.product_id) ?? 0) + l.net_cents);
  return [...by].map(([productId, cents]) => ({ productId, cents }));
};

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of items) out.set(key(x), [...(out.get(key(x)) ?? []), x]);
  return out;
}

type Shares = Sale['shares'];
const DONE_REFUNDS = `SELECT p.invoice_id, r.payment_id, r.amount_cents, coalesce(r.finished_at, r.created_at) AS at
  FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.status = 'done' ORDER BY at, r.id`;

function sales(ctx: Ctx): Sale[] {
  const day = (iso: string) => businessDate(ctx, new Date(iso));
  const splits = allDealSplits(ctx);
  const all = (sql: string) => ctx.db.prepare(sql).all();
  const lines = groupBy(
    all(
      'SELECT coalesce(quote_id, invoice_id) AS doc, product_id, net_cents FROM line_items WHERE picked = 1',
    ) as { doc: string; product_id: string | null; net_cents: number }[],
    (l) => l.doc,
  );
  const deals = all(
    `SELECT d.id, d.name, d.owner_id, d.amount_cents, d.currency, ${DEAL_DAY('d')} AS day, d.closed_at,
       d.close_date, s.outcome, d.archived_at
     FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id`,
  ) as {
    id: string;
    name: string;
    owner_id: string | null;
    amount_cents: number | null;
    currency: string;
    day: string;
    closed_at: string | null;
    close_date: string | null;
    outcome: string;
    archived_at: string | null;
  }[];
  const credit = new Map<string, Shares>(
    deals.map((d) => [
      d.id,
      splits.get(d.id) ?? (d.owner_id === null ? [] : [{ userId: d.owner_id, percent: 100 }]),
    ]),
  );
  const quotes = all(
    `SELECT id, number, deal_id, currency, total_cents FROM quotes WHERE status = 'accepted' ORDER BY decided_at`,
  ) as {
    id: string;
    number: number;
    deal_id: string | null;
    currency: string;
    total_cents: number;
  }[];
  const acceptedFor = new Map(quotes.map((q) => [q.deal_id, q]));
  const invoices = all(
    `SELECT i.id, i.number, i.currency, i.total_cents, i.deal_id, q.deal_id AS quote_deal, c.owner_id
     FROM invoices i LEFT JOIN quotes q ON q.id = i.quote_id LEFT JOIN contacts c ON c.id = i.contact_id`,
  ) as {
    id: string;
    number: number;
    currency: string;
    total_cents: number;
    deal_id: string | null;
    quote_deal: string | null;
    owner_id: string | null;
  }[];
  const payments = groupBy(
    all(
      'SELECT id, invoice_id, amount_cents, paid_at AS at FROM payments ORDER BY paid_at, id',
    ) as {
      id: string;
      invoice_id: string;
      amount_cents: number;
      at: string;
    }[],
    (p) => p.invoice_id,
  );
  const refunds = groupBy(
    all(DONE_REFUNDS) as {
      invoice_id: string;
      payment_id: string;
      amount_cents: number;
      at: string;
    }[],
    (r) => r.invoice_id,
  );

  const out: Sale[] = [];
  for (const i of invoices) {
    const paid = payments.get(i.id) ?? [];
    if (paid.length === 0 || i.total_cents === 0) continue;
    const dealId = i.deal_id ?? i.quote_deal;
    const steps: Step[] = [];
    let kept = 0;
    const step = (kind: Step['kind'], at: string, origin: string, cents: number) => {
      steps.push({ day: day(at), origin: day(origin), kind, before: kept, after: kept + cents });
      kept += cents;
    };
    const moves = [
      ...paid.map((p) => ({
        kind: 'paid' as const,
        at: p.at,
        origin: p.at,
        cents: p.amount_cents,
      })),
      ...(refunds.get(i.id) ?? []).map((r) => ({
        kind: 'refund' as const,
        at: r.at,
        origin: paid.find((p) => p.id === r.payment_id)?.at ?? r.at,
        cents: -r.amount_cents,
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    for (const m of moves) step(m.kind, m.at, m.origin, m.cents);
    out.push({
      basis: 'paid_invoices',
      id: i.id,
      dealId,
      invoiceId: i.id,
      label: `Invoice ${invoiceLabel(i)}`,
      currency: i.currency,
      total: i.total_cents,
      parts: partsOf(lines.get(i.id) ?? []),
      shares:
        (dealId === null ? undefined : credit.get(dealId)) ??
        (i.owner_id === null ? [] : [{ userId: i.owner_id, percent: 100 }]),
      steps,
    });
  }

  for (const d of deals) {
    if (d.outcome !== 'won' || d.archived_at !== null || (d.amount_cents ?? 0) <= 0) continue;
    const total = d.amount_cents ?? 0;
    const q = acceptedFor.get(d.id);
    // Accepting a quote sets the deal's amount, tax included; its lines say what is before tax.
    const same = q?.total_cents === total && q.currency === d.currency;
    const won = d.close_date ?? (d.closed_at === null ? d.day : day(d.closed_at));
    const steps: Step[] = [{ day: won, origin: won, kind: 'won', before: 0, after: total }];
    let kept = total;
    const back = invoices
      .filter((i) => (i.deal_id ?? i.quote_deal) === d.id)
      .flatMap((i) => (refunds.get(i.id) ?? []).map((r) => ({ ...r, currency: i.currency })))
      .sort((a, b) => a.at.localeCompare(b.at));
    for (const r of back) {
      const cents = Math.min(convert(ctx, r.amount_cents, r.currency, d.currency, won), kept);
      const on = day(r.at) < won ? won : day(r.at);
      steps.push({ day: on, origin: won, kind: 'refund', before: kept, after: kept - cents });
      kept -= cents;
    }
    out.push({
      basis: 'won_deals',
      id: d.id,
      dealId: d.id,
      invoiceId: null,
      label: same ? `${d.name} (${quoteLabel(q)})` : d.name,
      currency: d.currency,
      total,
      parts: same ? partsOf(lines.get(q.id) ?? []) : [{ productId: null, cents: total }],
      shares: credit.get(d.id) ?? [],
      steps,
    });
  }
  return out;
}

/** What each person earned from `from` to `to` (months, YYYY-MM), and from what. */
export function commissionReport(
  ctx: Ctx,
  range: { from: string; to: string },
  userId?: string,
): CommissionReport {
  const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use YYYY-MM');
  const { from, to } = parseInput(
    z
      .object({ from: month, to: month })
      .refine((r) => r.from <= r.to, 'the first month comes after the last'),
    range,
    'months',
  );
  const months: string[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) {
    if (months.length === 36) throw new SamError('VALIDATION', 'Choose at most 36 months');
    months.push(m);
  }
  const rules = listCommissionRules(ctx);
  const people = ctx.db
    .prepare('SELECT id, name, coalesce(custom_role_id, role) AS role FROM users')
    .all() as { id: string; name: string; role: string }[];
  const roleOf = new Map(people.map((p) => [p.id, p.role]));

  /** The one rule for this person, product and day (rules come newest first). */
  const ruleFor = (s: Sale, user: string, productId: string | null, on: string) => {
    let best: CommissionRule | undefined;
    let score = -1;
    for (const r of rules) {
      if (r.basis !== s.basis || r.startsOn > on || (r.endsOn !== null && r.endsOn < on)) continue;
      if (r.productId !== null && r.productId !== productId) continue;
      if (r.userId !== null && r.userId !== user) continue;
      if (r.roleId !== null && r.roleId !== roleOf.get(user)) continue;
      const n =
        (r.productId === null ? 0 : 4) + (r.userId === null ? 0 : 2) + (r.roleId === null ? 0 : 1);
      if (n > score) [best, score] = [r, n];
    }
    return best;
  };

  const left = new Set<string>();
  /** Sold so far, by person, rule and month of the sale: what tiers look at. */
  const sold = new Map<string, number>();
  const lines: CommissionLine[] = [];
  const steps = sales(ctx)
    .flatMap((sale) => sale.steps.map((step) => ({ sale, step })))
    .sort((a, b) => a.step.day.localeCompare(b.step.day));
  for (const { sale: s, step } of steps) {
    /** Someone's part of an amount that counts in full once the whole sale does. */
    const change = (cents: number, user: string) => {
      const at = (kept: number) =>
        shareOfCents(Math.round((cents * kept) / s.total), s.shares, user);
      return at(step.after) - at(step.before);
    };
    for (const { userId: user } of s.shares) {
      if (userId !== undefined && user !== userId) continue;
      const byRule = new Map<CommissionRule, number>();
      for (const p of s.parts) {
        const rule = ruleFor(s, user, p.productId, step.origin);
        if (rule !== undefined) byRule.set(rule, (byRule.get(rule) ?? 0) + p.cents);
      }
      for (const [rule, cents] of byRule) {
        const theirs = change(cents, user);
        const home = toHomeCents(ctx, Math.abs(theirs), s.currency, step.origin);
        if (home === null) {
          left.add(s.id);
          continue;
        }
        const base = Math.sign(theirs) * home;
        let earned: number;
        if (rule.fixedCents !== null) earned = change(rule.fixedCents, user);
        else {
          const key = `${user} ${rule.id} ${step.origin.slice(0, 7)}`;
          const had = sold.get(key) ?? 0;
          const pay = (n: number) => tieredCommission(n, rule.rateBp ?? 0, rule.tiers);
          earned = pay(had + base) - pay(had);
          sold.set(key, had + base);
        }
        lines.push({
          userId: user,
          day: step.day,
          month: step.day.slice(0, 7),
          kind: step.kind,
          dealId: s.dealId,
          invoiceId: s.invoiceId,
          label: s.label,
          rule: rule.name,
          baseCents: base,
          cents: earned,
        });
      }
    }
  }
  const shown = lines.filter((l) => l.month >= from && l.month <= to).reverse();
  return {
    currency: defaultCurrency(ctx),
    months,
    people: people
      .map((p) => {
        const mine = shown.filter((l) => l.userId === p.id);
        const byMonth = months.map((m) =>
          mine.reduce((n, l) => n + (l.month === m ? l.cents : 0), 0),
        );
        return {
          userId: p.id,
          name: p.name,
          byMonth,
          totalCents: byMonth.reduce((a, b) => a + b, 0),
          any: mine.length > 0,
        };
      })
      .filter((p) => p.any || p.userId === userId)
      .sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name))
      .map(({ any: _any, ...p }) => p),
    lines: shown,
    unconverted: left.size,
  };
}

const nextMonth = (m: string) =>
  new Date(Date.parse(`${m}-28`) + 5 * 86_400_000).toISOString().slice(0, 7);

/** Without a rate nothing is taken back here; the sale itself is then left out and counted. */
function convert(ctx: Ctx, cents: number, from: string, to: string, day: string): number {
  return convertCents(ctx, cents, from, to, day) ?? 0;
}

const KINDS: Record<Step['kind'], string> = { won: 'Won', paid: 'Paid', refund: 'Refund' };

/** Every line of the report, for a spreadsheet. */
export function commissionCsv(r: CommissionReport): string {
  const names = new Map(r.people.map((p) => [p.userId, p.name]));
  const amount = (c: number) => (c / 100).toFixed(2);
  const rows = [
    [
      'Person',
      'Date',
      'What',
      'From',
      'Rule',
      `Amount before tax (${r.currency})`,
      `Commission (${r.currency})`,
    ].map(csvCell),
    ...r.lines.map((l) => [
      csvCell(names.get(l.userId) ?? ''),
      l.day,
      KINDS[l.kind],
      csvCell(l.label),
      csvCell(l.rule),
      amount(l.baseCents),
      amount(l.cents),
    ]),
  ];
  return `${rows.map((x) => x.join(',')).join('\r\n')}\r\n`;
}
