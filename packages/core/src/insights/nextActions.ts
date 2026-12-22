import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { stuckDeals } from '../crm/stuckDeals.js';
import { parseInput } from '../crm/validation.js';
import { addDays, businessDate, businessToday } from '../revenue/documents.js';
import { invoiceLabel, listInvoices } from '../revenue/invoices.js';
import { formatMoney } from '../revenue/money.js';
import { listRenewals } from '../revenue/renewals.js';
import { listContracts } from '../service/contracts.js';
import { agoWords } from '../util/agoWords.js';
import { hottestLeads } from './scoring.js';

/**
 * What to do next, across everyone: one list, most urgent first, worked out from the records
 * by plain rules (no AI, so it is quick and always the same). Each person can dismiss a line
 * or put it off; it comes back only if something new happens, such as another reply.
 */
export interface NextAction {
  /** Names the thing and the state it is in, so a new reply makes a new line. */
  key: string;
  kind: 'ticket' | 'invoice' | 'reply' | 'deal' | 'renewal' | 'lead';
  title: string;
  why: string;
  /** The screen to do it on, and the record there. */
  screen: 'tickets' | 'money' | 'contacts' | 'chats' | 'deals' | 'contracts' | 'renewals';
  id: string;
  button: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A ticket this close to its target is about to be late. */
const NEAR_HOURS = 4;
/** An open deal with nothing happening for this long has gone quiet. */
const QUIET_DAYS = 14;
const REPLY_DAYS = 30;
const RENEWAL_DAYS = 30;
const HOT_SCORE = 20;
const MAX_ACTIONS = 100;

const NAME = `coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, 'Someone')`;

function inWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${String(hours)} hours` : `${String(Math.round(hours / 24))} days`;
}

function tickets(ctx: Ctx): (NextAction & { late: boolean })[] {
  const now = ctx.now().getTime();
  const rows = ctx.db
    .prepare(
      `SELECT * FROM (SELECT id, number, subject, first_responded_at IS NULL AS unanswered,
         CASE WHEN first_responded_at IS NULL AND first_response_due_at IS NOT NULL
           THEN min(first_response_due_at, coalesce(resolution_due_at, first_response_due_at))
           ELSE resolution_due_at END AS due
       FROM tickets WHERE status IN ('new', 'open')) WHERE due <= ? ORDER BY due LIMIT 50`,
    )
    .all(new Date(now + NEAR_HOURS * HOUR_MS).toISOString()) as {
    id: string;
    number: number;
    subject: string;
    unanswered: number;
    due: string;
  }[];
  return rows.map((t) => {
    const left = Date.parse(t.due) - now;
    return {
      key: `ticket:${t.id}:${t.due}`,
      kind: 'ticket',
      title: `${t.unanswered === 1 ? 'Answer' : 'Solve'} ticket #${String(t.number)} “${t.subject}”`,
      why:
        left <= 0 ? `It is ${inWords(-left)} past its target` : `Its target is in ${inWords(left)}`,
      screen: 'tickets',
      id: t.id,
      button: 'Open ticket',
      late: left <= 0,
    };
  });
}

function lateInvoices(ctx: Ctx): NextAction[] {
  const today = Date.parse(businessToday(ctx));
  const names = ctx.db.prepare(`SELECT ${NAME} FROM contacts c WHERE c.id = ?`).pluck();
  return listInvoices(ctx, { status: 'open', overdue: true })
    .sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''))
    .map((i) => {
      const who = i.contactId === null ? undefined : (names.get(i.contactId) as string | undefined);
      const days = Math.round((today - Date.parse(i.dueDate ?? '')) / DAY_MS);
      return {
        key: `invoice:${i.id}:${i.dueDate ?? ''}:${String(i.balanceCents)}`,
        kind: 'invoice',
        title: `Ask ${who ?? 'the customer'} for ${formatMoney(i.balanceCents, i.currency)}`,
        why: `${invoiceLabel(i)} was due ${agoWords(days)}`,
        screen: 'money',
        id: i.id,
        button: 'Open invoice',
      };
    });
}

/** Emails and website chats from people who have had no answer since. */
function replies(ctx: Ctx): NextAction[] {
  const now = ctx.now().getTime();
  const since = new Date(now - REPLY_DAYS * DAY_MS).toISOString();
  const emails = ctx.db
    .prepare(
      `SELECT c.id, ${NAME} AS name, r.at FROM (
         SELECT contact_id, max(occurred_at) AS at FROM events
         WHERE type = 'email.replied' AND occurred_at > ? GROUP BY contact_id) r
       JOIN contacts c ON c.id = r.contact_id
       WHERE c.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.created_at > r.at)
         AND NOT EXISTS (SELECT 1 FROM tickets t JOIN ticket_messages x ON x.ticket_id = t.id
           WHERE t.contact_id = c.id AND x.created_at >= r.at)`,
    )
    .all(since) as { id: string; name: string; at: string }[];
  const chats = ctx.db
    .prepare(
      `SELECT h.id, coalesce(h.visitor_name, h.visitor_email, 'A website visitor') AS name,
         h.last_message_at AS at
       FROM chats h WHERE h.status = 'open' AND h.last_message_at > ? AND (
         SELECT m.direction FROM chat_messages m WHERE m.chat_id = h.id
         ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) = 'in'`,
    )
    .all(since) as { id: string; name: string; at: string }[];
  const waited = (at: string) => inWords(now - Date.parse(at));
  return [
    ...emails.map((r) => ({
      ...r,
      kind: 'reply' as const,
      key: `reply:${r.id}:${r.at}`,
      title: `Reply to ${r.name}`,
      why: `Their email has waited ${waited(r.at)}`,
      screen: 'contacts' as const,
      button: 'Open contact',
    })),
    ...chats.map((r) => ({
      ...r,
      kind: 'reply' as const,
      key: `chat:${r.id}:${r.at}`,
      title: `Answer ${r.name} in the website chat`,
      why: `They have waited ${waited(r.at)}`,
      screen: 'chats' as const,
      button: 'Open chat',
    })),
  ]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(({ key, kind, title, why, screen, id, button }) => ({
      key,
      kind,
      title,
      why,
      screen,
      id,
      button,
    }));
}

function quietDeals(ctx: Ctx): NextAction[] {
  const now = ctx.now().getTime();
  const today = businessToday(ctx);
  const stuck = new Map(stuckDeals(ctx).map((d) => [d.dealId, d]));
  const rows = ctx.db
    .prepare(
      `SELECT d.id, d.name, d.close_date, d.amount_cents,
         max(d.updated_at,
           coalesce((SELECT max(e.occurred_at) FROM events e WHERE e.deal_id = d.id), ''),
           coalesce((SELECT max(n.created_at) FROM notes n WHERE n.deal_id = d.id), ''),
           coalesce((SELECT max(m.created_at) FROM messages m WHERE m.contact_id = d.contact_id), '')
         ) AS last
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.archived_at IS NULL AND s.outcome = 'open'
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id = d.id AND t.status = 'open' AND t.due_at > ?)
       ORDER BY d.amount_cents DESC, d.id`,
    )
    .all(timestamp(ctx)) as {
    id: string;
    name: string;
    close_date: string | null;
    last: string;
  }[];
  return rows.flatMap((d) => {
    const quiet = Math.floor((now - Date.parse(d.last)) / DAY_MS);
    const slow = stuck.get(d.id);
    const why =
      d.close_date !== null && d.close_date < today
        ? `It was meant to close ${agoWords(Math.round((Date.parse(today) - Date.parse(d.close_date)) / DAY_MS))}`
        : slow !== undefined
          ? `It has been in “${slow.stageName}” for ${String(slow.days)} days`
          : quiet >= QUIET_DAYS
            ? `The last thing that happened was ${agoWords(quiet)}`
            : null;
    if (why === null) return [];
    return [
      {
        key: `deal:${d.id}:${d.last}`,
        kind: 'deal' as const,
        title: `Move “${d.name}” along`,
        why,
        screen: 'deals' as const,
        id: d.id,
        button: 'Open deal',
      },
    ];
  });
}

function renewals(ctx: Ctx): NextAction[] {
  const today = businessToday(ctx);
  const until = addDays(today, RENEWAL_DAYS);
  const planned = listRenewals(ctx).filter(
    (r) => r.status === 'planned' && r.makeOn !== null && r.makeOn <= until,
  );
  const followed = new Set(planned.map((r) => r.contractId));
  const inDays = (date: string) => {
    const days = Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS);
    return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${String(days)} days`;
  };
  return [
    ...planned.map((r) => ({
      on: r.makeOn ?? '',
      key: `renewal:${r.id}:${r.makeOn ?? ''}`,
      kind: 'renewal' as const,
      title: `Talk to ${r.customer ?? 'the customer'} about renewing`,
      why: `“${r.name}” comes up for renewal ${inDays(r.makeOn ?? '')}`,
      screen: 'renewals' as const,
      id: r.id,
      button: 'Open renewals',
    })),
    ...listContracts(ctx)
      .filter((c) => c.status === 'running' && c.endsOn !== null && c.endsOn <= until)
      .filter((c) => !followed.has(c.id))
      .map((c) => ({
        on: c.endsOn ?? '',
        key: `contract:${c.id}:${c.endsOn ?? ''}`,
        kind: 'renewal' as const,
        title: `Talk to ${c.contactName ?? c.companyName ?? 'the customer'} about renewing`,
        why: `The contract “${c.name}” ends ${inDays(c.endsOn ?? '')}`,
        screen: 'contracts' as const,
        id: c.id,
        button: 'Open contract',
      })),
  ]
    .sort((a, b) => a.on.localeCompare(b.on))
    .map(({ key, kind, title, why, screen, id, button }) => ({
      key,
      kind,
      title,
      why,
      screen,
      id,
      button,
    }));
}

/** Leads with a high score whom nobody wrote to, noted or planned something for this week. */
function hotLeads(ctx: Ctx): NextAction[] {
  const week = new Date(ctx.now().getTime() - 7 * DAY_MS).toISOString();
  const touched = ctx.db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM messages WHERE contact_id = @id AND created_at > @week)
         OR EXISTS (SELECT 1 FROM notes WHERE contact_id = @id AND created_at > @week)
         OR EXISTS (SELECT 1 FROM tasks WHERE contact_id = @id AND status = 'open')`,
    )
    .pluck();
  return hottestLeads(ctx, { limit: 20, minScore: HOT_SCORE })
    .filter((l) => touched.get({ id: l.contactId, week }) === 0)
    .map((l) => ({
      key: `lead:${l.contactId}:${businessToday(ctx).slice(0, 7)}`,
      kind: 'lead',
      title: `Get in touch with ${l.name}`,
      why: `A hot lead (${String(l.score)} points: ${l.breakdown[0]?.rule.toLowerCase() ?? 'active lately'})`,
      screen: 'contacts',
      id: l.contactId,
      button: 'Open contact',
    }));
}

/** Everything to do now, most urgent first, without what this person set aside. */
export function dailyActions(ctx: Ctx, userId: string): NextAction[] {
  const aside = new Set(
    ctx.db
      .prepare(
        'SELECT action_key FROM set_aside_actions WHERE user_id = ? AND (until IS NULL OR until > ?)',
      )
      .pluck()
      .all(userId, businessToday(ctx)) as string[],
  );
  const due = tickets(ctx);
  const plain = ({ late: _late, ...t }: NextAction & { late: boolean }): NextAction => t;
  return [
    ...due.filter((t) => t.late).map(plain),
    ...replies(ctx),
    ...due.filter((t) => !t.late).map(plain),
    ...lateInvoices(ctx),
    ...renewals(ctx),
    ...quietDeals(ctx),
    ...hotLeads(ctx),
  ]
    .filter((a) => !aside.has(a.key))
    .slice(0, MAX_ACTIONS);
}

const asideInput = z
  .object({
    key: z.string().min(1).max(300),
    /** Days until it comes back, or null to dismiss it. */
    days: z.number().int().min(1).max(60).nullable(),
  })
  .strict();

export function setAsideAction(ctx: Ctx, userId: string, input: z.input<typeof asideInput>): void {
  const v = parseInput(asideInput, input, 'choice');
  // Old ones are about states long gone, so they are not kept.
  const old = new Date(ctx.now().getTime() - 365 * DAY_MS).toISOString();
  ctx.db.prepare('DELETE FROM set_aside_actions WHERE created_at < ?').run(old);
  ctx.db
    .prepare(
      `INSERT INTO set_aside_actions (user_id, action_key, until, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, action_key) DO UPDATE SET until = excluded.until, created_at = excluded.created_at`,
    )
    .run(
      userId,
      v.key,
      v.days === null ? null : addDays(businessDate(ctx, ctx.now()), v.days),
      timestamp(ctx),
    );
}
