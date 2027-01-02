import { SamError } from '../errors.js';
import { contractPeriod, contractsFor } from '../service/contractUse.js';
import { businessToday, formatDate } from '../revenue/documents.js';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import type { Ctx } from './context.js';

/**
 * Customer health: 0 (likely to leave) to 100 (happy), worked out from plain facts, with the
 * reasons shown. Everyone starts at 100 and only known problems take points away, so
 * something SAM doesn't know never counts against a customer.
 */
export interface HealthFacts {
  openTickets: number;
  /** Open tickets past their reply or solve target. */
  lateTickets: number;
  /** Average of the last year's survey answers, 0 (worst) to 1 (best); null: none. */
  satisfaction: number | null;
  overdueInvoices: number;
  /** Whole days since the customer was last in touch; null: nothing recorded. */
  quietDays: number | null;
  /** When their service contract ends; null: none, or no end date. */
  renewsOn: string | null;
  /** Whole days until then; below zero once it has ended. */
  renewsInDays: number | null;
}

export interface HealthReason {
  text: string;
  /** Points taken away (0 for good news). */
  points: number;
}

export interface Health {
  score: number;
  level: 'good' | 'watch' | 'at_risk';
  /** The biggest problems first. */
  reasons: HealthReason[];
  /** What SAM has nothing recorded about; it didn't change the score. */
  unknown: string[];
}

const count = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;

export function healthScore(f: HealthFacts): Health {
  const reasons: HealthReason[] = [];
  const unknown: string[] = [];
  const add = (points: number, text: string) => reasons.push({ points, text });
  if (f.openTickets > 0) {
    const points = f.openTickets >= 6 ? 10 : f.openTickets >= 3 ? 5 : 0;
    add(points, count(f.openTickets, 'open ticket'));
  }
  if (f.lateTickets > 0) {
    add(Math.min(30, 10 * f.lateTickets), `${count(f.lateTickets, 'ticket')} past the target time`);
  }
  if (f.satisfaction === null) unknown.push('Satisfaction: no survey answers in the last year');
  else {
    const percent = `${String(Math.round(f.satisfaction * 100))}%`;
    if (f.satisfaction < 0.5) add(25, `Unhappy survey answers (${percent})`);
    else if (f.satisfaction < 0.75) add(10, `Mixed survey answers (${percent})`);
    else add(0, `Happy survey answers (${percent})`);
  }
  if (f.overdueInvoices > 0) {
    add(Math.min(25, 10 + 5 * f.overdueInvoices), count(f.overdueInvoices, 'overdue invoice'));
  }
  if (f.quietDays === null) unknown.push('Activity: nothing recorded from them yet');
  else {
    const points = f.quietDays > 180 ? 20 : f.quietDays > 90 ? 10 : 0;
    add(
      points,
      f.quietDays === 0 ? 'In touch today' : `Last in touch ${count(f.quietDays, 'day')} ago`,
    );
  }
  if (f.renewsOn === null || f.renewsInDays === null) {
    unknown.push('Renewal: no service contract with an end date');
  } else if (f.renewsInDays < 0) add(20, `Contract ended on ${formatDate(f.renewsOn)}`);
  else add(f.renewsInDays <= 30 ? 10 : 0, `Contract runs until ${formatDate(f.renewsOn)}`);
  const score = Math.max(0, 100 - reasons.reduce((n, r) => n + r.points, 0));
  return {
    score,
    level: score < 50 ? 'at_risk' : score < 80 ? 'watch' : 'good',
    reasons: reasons.sort((a, b) => b.points - a.points),
    unknown,
  };
}

/** Events where the customer and the business were really in touch. */
const IN_TOUCH = [
  'booking.created',
  'call.logged',
  'chat.received',
  'document.opened',
  'email.clicked',
  'email.opened',
  'email.replied',
  'form.submitted',
  'invoice.paid',
  'meeting.logged',
  'payment.received',
  'portal.request',
  'quote.accepted',
  'quote.declined',
  'sms.received',
  'facebook.received',
  'instagram.received',
  'telegram.received',
  'survey.answered',
  'ticket.created',
];

const DAY = 86_400_000;

function facts(ctx: Ctx, type: 'contact' | 'company', id: string): HealthFacts {
  const today = businessToday(ctx);
  // The person, or everyone at the company.
  const people =
    type === 'contact' ? 'SELECT @id' : 'SELECT id FROM contacts WHERE company_id = @id';
  const theirs = (t: string) =>
    `(${t}.contact_id IN (${people})${type === 'company' ? ` OR ${t}.company_id = @id` : ''})`;
  // "+e.type" makes SQLite start from the customer, not from every event of that type.
  const row = ctx.db
    .prepare(
      `SELECT
         (SELECT count(*) FROM tickets t WHERE ${theirs('t')}
            AND t.status IN ('new', 'open', 'pending')) AS open,
         (SELECT count(*) FROM tickets t WHERE ${theirs('t')}
            AND t.status IN ('new', 'open', 'pending') AND (t.resolution_breached_at IS NOT NULL
              OR (t.first_response_breached_at IS NOT NULL AND t.first_responded_at IS NULL))) AS late,
         (SELECT avg(CASE s.survey WHEN 'csat' THEN (s.score - 1) / 4.0 ELSE s.score / 10.0 END)
            FROM survey_responses s WHERE s.contact_id IN (${people}) AND s.created_at >= @year) AS happy,
         (SELECT count(*) FROM invoices i WHERE ${theirs('i')}
            AND i.status = 'open' AND i.due_date < @today) AS overdue,
         (SELECT max(e.occurred_at) FROM events e WHERE ${theirs('e')}
            AND +e.type IN (${IN_TOUCH.map((t) => `'${t}'`).join(', ')})) AS last`,
    )
    .get({ id, today, year: new Date(ctx.now().getTime() - 365 * DAY).toISOString() }) as {
    open: number;
    late: number;
    happy: number | null;
    overdue: number;
    last: string | null;
  };
  const contracts = contractsFor(
    ctx,
    type === 'contact' ? id : null,
    type === 'company' ? id : null,
  ).filter((c) => c.starts_on <= today);
  const running = contracts.filter((c) => contractPeriod(c, today) !== null);
  // One that never ends means there is nothing to renew.
  const ends = (running.length > 0 ? running : contracts).map((c) => c.ends_on);
  const renewsOn = ends.includes(null) ? null : ([...ends].sort().at(-1) ?? null);
  return {
    openTickets: row.open,
    lateTickets: row.late,
    satisfaction: row.happy,
    overdueInvoices: row.overdue,
    quietDays:
      row.last === null
        ? null
        : Math.max(0, Math.floor((ctx.now().getTime() - Date.parse(row.last)) / DAY)),
    renewsOn,
    renewsInDays:
      renewsOn === null ? null : Math.round((Date.parse(renewsOn) - Date.parse(today)) / DAY),
  };
}

export interface CustomerHealth extends Health {
  type: 'contact' | 'company';
  id: string;
  name: string;
  /** Whole days since the customer was last in touch; null: nothing recorded. */
  quietDays: number | null;
}

/** The health of one company, or of one person. */
export function customerHealth(ctx: Ctx, type: 'contact' | 'company', id: string): CustomerHealth {
  // The type can come straight from a request.
  if (!['contact', 'company'].includes(type)) {
    throw new SamError('VALIDATION', 'Say whether it is a company or a person');
  }
  let name: string;
  if (type === 'company') name = getCompany(ctx, id).name;
  else {
    const c = getContact(ctx, id);
    name = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || (c.email ?? c.phone ?? 'Someone');
  }
  const f = facts(ctx, type, id);
  return { type, id, name, quietDays: f.quietDays, ...healthScore(f) };
}

/**
 * Every customer, the ones most at risk first: companies, and people with no company, who
 * have a ticket, an invoice or a service contract (or are marked as customers).
 */
export function listCustomerHealth(ctx: Ctx): CustomerHealth[] {
  const used = (column: string) =>
    ['tickets', 'invoices', 'service_contracts']
      .map((t) => `SELECT ${column} FROM ${t} WHERE ${column} IS NOT NULL`)
      .join(' UNION ');
  // shortcut: one query per customer, and at most 1000; keep scores in a table if that gets slow
  const rows = ctx.db
    .prepare(
      `SELECT 'company' AS type, id FROM companies c WHERE archived_at IS NULL AND (id IN (${used('company_id')})
           OR EXISTS (SELECT 1 FROM contacts p WHERE p.company_id = c.id AND p.archived_at IS NULL
             AND (p.lifecycle_stage = 'customer' OR p.id IN (${used('contact_id')}))))
       UNION ALL
       SELECT 'contact', id FROM contacts WHERE archived_at IS NULL AND company_id IS NULL
         AND (lifecycle_stage = 'customer' OR id IN (${used('contact_id')}))
       LIMIT 1000`,
    )
    .all() as { type: 'contact' | 'company'; id: string }[];
  return rows
    .map((r) => customerHealth(ctx, r.type, r.id))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
}
