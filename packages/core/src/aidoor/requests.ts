import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import type { EmailTransport } from '../channels/email.js';
import { addNote, createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { createDeal } from '../crm/deals.js';
import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { listBlockedSenders } from '../forms/heldEntries.js';
import { isBlockedAddress } from '../forms/isBlockedAddress.js';
import { contactForEmail } from '../inbound/inbound.js';
import { getRelayConnection } from '../relay/relay.js';
import { formatDate } from '../revenue/documents.js';
import { invoiceLabel, listInvoices } from '../revenue/invoices.js';
import { formatMoney } from '../revenue/money.js';
import { listOrders, orderLabel, type OrderStatus } from '../revenue/orders.js';
import { bookSlot, formatBookingTime, listBookingPages } from '../service/booking.js';
import { answerCallerCheck, sendCallerCode } from '../service/callerChecks.js';
import { portalLinkContact, sealForLink } from '../service/portal.js';
import { addCustomerMessage, createTicket, findTicketByNumber } from '../service/tickets.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { doorAllows, getAiDoor, type DoorRule } from './door.js';
import { sameNumber } from './sameNumber.js';

/**
 * What customers' AI assistants ask for (door.ts says what they may). Every word of it is
 * untrusted: it is shown to a person and never given to SAM's own AI. Bookings, quotes and
 * support requests wait for a person's yes. An invoice or order is only looked up after the
 * customer passed on a one-time code from the address on file, and an assistant is never told
 * whether somebody is a customer.
 */

/** Must match the relay (packages/relay/src/aiDoor.ts). */
export const AI_ANSWER_INFO = 'sam-ai-v1';
const TASK = 'Check what customers’ AI assistants asked for';
const WAIT_DAYS = 30;
const KEEP_DAYS = 90;
const DAY_MS = 86_400_000;
/** Codes one customer can be sent in a day because an assistant asked. */
const CODES_A_DAY = 3;

const reference = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const assistant = z.string().trim().min(1).max(60);
const person = {
  name: z.string().trim().min(1).max(100),
  email: z
    .email()
    .max(254)
    .refine((e) => normalizeEmail(e) !== null, 'is not an email address'),
};
const words = z.string().trim().min(1).max(5000);

const askSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('booking'),
      ref: reference,
      assistant,
      ...person,
      page: z.string().min(1).max(60),
      start: z.iso.datetime({ offset: true }),
      note: z.string().trim().max(2000),
    })
    .strict(),
  z
    .object({
      type: z.literal('quote'),
      ref: reference,
      assistant,
      ...person,
      phone: z.string().trim().max(50),
      what: words,
    })
    .strict(),
  z
    .object({
      type: z.literal('support'),
      ref: reference,
      assistant,
      token: reference,
      /** A new request has a subject, an answer the number of the request. */
      subject: z.string().trim().max(300),
      ticket: z.number().int().positive().nullable(),
      text: words,
    })
    .strict(),
  z.object({ type: z.literal('code'), ref: reference, assistant, email: person.email }).strict(),
  z
    .object({
      type: z.literal('lookup'),
      ref: reference,
      code: z.string().min(1).max(20),
      number: z.string().max(40),
    })
    .strict(),
]);
type Ask = z.infer<typeof askSchema>;

/** What is kept of a request until it is decided. */
type Details =
  | { name: string; page: string; start: string; note: string }
  | { name: string; phone: string; what: string }
  | { subject: string; ticket: number | null; text: string };

type Kind = 'booking' | 'quote' | 'support' | 'lookup';
interface Row {
  id: string;
  kind: Kind;
  assistant: string;
  contact_id: string | null;
  email: string | null;
  details: string | null;
  reference: string | null;
  check_id: string | null;
  status: 'waiting' | 'approved' | 'declined' | 'answered' | 'expired';
  answer: string | null;
  result_type: 'booking' | 'deal' | 'ticket' | null;
  result_id: string | null;
  received_at: string;
  decided_at: string | null;
}

const RULE_OF: Record<Ask['type'], DoorRule> = {
  booking: 'booking',
  quote: 'quote',
  support: 'support',
  code: 'lookup',
  lookup: 'lookup',
};

/** Marks a look-up whose code still has to be sent. */
const CODE_DUE = '"code"';

/**
 * Takes in one thing an assistant asked for, from the relay. The rules are checked again here:
 * the relay may not have heard yet that the door was closed. Safe to repeat with the same key.
 */
export function receiveAiAsk(ctx: Ctx, raw: unknown, options: { key: string; at: Date }): void {
  const v = parseInput(askSchema, raw, 'request from an AI assistant');
  if (!doorAllows(ctx, RULE_OF[v.type])) {
    throw new SamError('CONFLICT', 'AI assistants may not ask for this now');
  }
  if (v.type === 'lookup') {
    answerLookup(ctx, v);
    return;
  }
  const seen = ctx.db.prepare('SELECT 1 FROM assistant_asks WHERE source_key = ?').get(options.key);
  if (seen !== undefined) return;
  const at = options.at.toISOString();
  const today = ctx.db
    .prepare('SELECT count(*) FROM assistant_asks WHERE substr(received_at, 1, 10) = ?')
    .pluck()
    .get(at.slice(0, 10)) as number;
  if (today >= getAiDoor(ctx).perDay) {
    throw new SamError('CONFLICT', 'AI assistants asked for more than you allow in a day');
  }
  const save = (kind: Kind, contactId: string | null, email: string | null, details: string) =>
    ctx.db
      .prepare(
        `INSERT INTO assistant_asks (id, kind, assistant, contact_id, email, details, reference,
           status, source_key, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
      )
      .run(ctx.newId(), kind, v.assistant, contactId, email, details, v.ref, options.key, at);
  if (v.type === 'code') {
    // Not the address itself: it may be a stranger's. Only customers have a contact_id.
    save('lookup', contactWith(ctx, v.email), null, CODE_DUE);
    return;
  }
  ctx.db.transaction(() => {
    if (v.type === 'support') {
      const contactId = portalLinkContact(ctx, v.token);
      if (v.ticket === null && v.subject === '') {
        throw new SamError('VALIDATION', 'A new support request needs a subject');
      }
      if (v.ticket !== null && findTicketByNumber(ctx, v.ticket)?.contactId !== contactId) {
        throw new SamError('NOT_FOUND', `No ticket #${String(v.ticket)} for this customer`);
      }
      const d: Details = { subject: v.subject, ticket: v.ticket, text: v.text };
      save('support', contactId, null, JSON.stringify(d));
    } else {
      const blocked = listBlockedSenders(ctx).map((b) => b.address);
      if (isBlockedAddress(v.email, blocked)) {
        throw new SamError('CONFLICT', 'You blocked this sender');
      }
      const d: Details =
        v.type === 'booking'
          ? { name: v.name, page: v.page, start: v.start, note: v.note }
          : { name: v.name, phone: v.phone, what: v.what };
      save(v.type, contactWith(ctx, v.email), v.email, JSON.stringify(d));
    }
    const asked = ctx.db
      .prepare("SELECT 1 FROM tasks WHERE title = ? AND status = 'open'")
      .get(TASK);
    if (asked === undefined) {
      createTask(ctx, {
        title: TASK,
        details: 'Open AI visitors. Say yes or no to each request.',
        priority: 'high',
      });
    }
  })();
}

/** The customer whose main address this is. A code only ever goes to that address. */
const contactWith = (ctx: Ctx, email: string): string | null =>
  (ctx.db
    .prepare('SELECT id FROM contacts WHERE lower(email) = lower(?) AND archived_at IS NULL')
    .pluck()
    .get(email.trim()) as string | undefined) ?? null;

/* ------------------------------------------------------------------ looking up */

/** The same words whatever went wrong, so nobody learns who is a customer. */
const NOT_RIGHT =
  'That did not work. The code may be wrong or too old, or nothing is on file for that address. Ask for a new code, or contact the business directly.';
const ORDER_WORDS: Record<OrderStatus, string> = {
  open: 'being prepared',
  part_delivered: 'partly delivered',
  delivered: 'delivered',
  cancelled: 'cancelled',
};
const NEWEST = 5;

/** Only this customer's own papers, with the least that answers the question. */
function papersOf(ctx: Ctx, contactId: string, asked: string): string {
  const invoices = listInvoices(ctx, { contactId })
    .filter((i) => i.contactId === contactId && i.status !== 'draft')
    .map((i) => {
      const owed =
        i.status !== 'open'
          ? ''
          : `, ${formatMoney(i.balanceCents, i.currency)} to pay${i.dueDate === null ? '' : `, due ${formatDate(i.dueDate)}`}${i.overdue ? ' (overdue)' : ''}`;
      const state = { open: 'open', paid: 'paid', void: 'cancelled', draft: '' }[i.status];
      return {
        label: invoiceLabel(i),
        at: i.createdAt,
        text: `Invoice ${invoiceLabel(i)}: ${state}, total ${formatMoney(i.totalCents, i.currency)}${owed}`,
      };
    });
  const orders = listOrders(ctx)
    .filter((o) => o.contactId === contactId)
    .map((o) => ({
      label: orderLabel(o),
      at: o.createdAt,
      text: `Order ${orderLabel(o)}: ${ORDER_WORDS[o.status]}, total ${formatMoney(o.totalCents, o.currency)}`,
    }));
  const all = [...invoices, ...orders].sort((a, b) => b.at.localeCompare(a.at));
  const found = asked.trim() === '' ? all : all.filter((x) => sameNumber(asked, x.label));
  return found.length === 0
    ? 'The code is right. There is no invoice or order with that number, or none at all.'
    : [
        'The code is right.',
        ...found.slice(0, NEWEST).map((x) => `- ${x.text}`),
        ...(found.length > NEWEST ? [`These are the newest ${String(NEWEST)}.`] : []),
      ].join('\n');
}

function answerLookup(ctx: Ctx, v: Extract<Ask, { type: 'lookup' }>): void {
  const row = ctx.db
    .prepare("SELECT * FROM assistant_asks WHERE reference = ? AND kind = 'lookup'")
    .get(v.ref) as Row | undefined;
  if (row?.status !== 'waiting') {
    throw new SamError('CONFLICT', 'This look-up is over');
  }
  let passed = false;
  if (row.check_id !== null) {
    try {
      passed = answerCallerCheck(ctx, row.check_id, v.code).status === 'passed';
    } catch {
      // Too late or too many tries: the same answer as a wrong code.
    }
  }
  const right = passed && row.contact_id !== null;
  ctx.db
    .prepare('UPDATE assistant_asks SET status = ?, answer = ?, decided_at = ? WHERE id = ?')
    .run(
      right ? 'answered' : 'waiting',
      right ? papersOf(ctx, row.contact_id ?? '', v.number) : NOT_RIGHT,
      right ? timestamp(ctx) : null,
      row.id,
    );
}

/** Sends the codes asked for, at most a few a day and never over a colleague's own check. */
async function sendCodes(ctx: Ctx, email: EmailTransport | null): Promise<void> {
  const due = ctx.db
    .prepare(
      "SELECT * FROM assistant_asks WHERE kind = 'lookup' AND details = ? ORDER BY received_at",
    )
    .all(CODE_DUE) as Row[];
  for (const row of due) {
    ctx.db.prepare('UPDATE assistant_asks SET details = NULL WHERE id = ?').run(row.id);
    if (row.contact_id === null || email === null || !doorAllows(ctx, 'lookup')) continue;
    const now = ctx.now().getTime();
    const { sent, busy } = ctx.db
      .prepare(
        `SELECT (SELECT count(*) FROM assistant_asks WHERE contact_id = @id AND kind = 'lookup'
             AND check_id IS NOT NULL AND received_at > @since) AS sent,
           (SELECT count(*) FROM caller_checks WHERE contact_id = @id AND status = 'waiting'
             AND expires_at > @now) AS busy`,
      )
      .get({
        id: row.contact_id,
        since: new Date(now - DAY_MS).toISOString(),
        now: timestamp(ctx),
      }) as { sent: number; busy: number };
    if (sent >= CODES_A_DAY || busy > 0) continue;
    try {
      const check = await sendCallerCode(
        ctx,
        { contactId: row.contact_id, by: 'An AI assistant', method: 'email', forAssistant: true },
        { email },
      );
      ctx.db.prepare('UPDATE assistant_asks SET check_id = ? WHERE id = ?').run(check.id, row.id);
    } catch {
      // On the do-not-send list, say. The assistant hears nothing that would give that away.
    }
  }
}

/* ------------------------------------------------------------------ a person decides */

export interface AiRequest {
  id: string;
  kind: Exclude<Kind, 'lookup'>;
  /** What it calls itself; nothing proves it. */
  assistant: string;
  contactId: string | null;
  contactName: string | null;
  /** What it asked for, ready to show. */
  facts: { label: string; value: string }[];
  receivedAt: string;
}

function factsOf(ctx: Ctx, row: Row): AiRequest['facts'] {
  const d = JSON.parse(row.details ?? '{}') as Record<string, string | number | null>;
  const text = (key: string) => String(d[key] ?? '');
  const who = [
    { label: 'Name', value: text('name') },
    { label: 'Email', value: row.email ?? '' },
  ];
  const all =
    row.kind === 'booking'
      ? [
          {
            label: 'What',
            value: listBookingPages(ctx).find((p) => p.slug === d.page)?.title ?? text('page'),
          },
          {
            label: 'When',
            value: formatBookingTime(text('start'), getSettings(ctx)?.timezone ?? 'UTC'),
          },
          ...who,
          { label: 'Note', value: text('note') },
        ]
      : row.kind === 'quote'
        ? [
            { label: 'Asks for', value: text('what') },
            ...who,
            { label: 'Phone', value: text('phone') },
          ]
        : [
            ...(d.ticket == null
              ? [{ label: 'Subject', value: text('subject') }]
              : [{ label: 'Answers request', value: `#${text('ticket')}` }]),
            { label: 'Message', value: text('text') },
          ];
  return all.filter((f) => f.value !== '');
}

const nameOf = (ctx: Ctx, id: string | null): string | null => {
  if (id === null) return null;
  const c = getContact(ctx, id);
  const name = [c.firstName, c.lastName].filter((x) => x !== null && x !== '').join(' ');
  return name === '' ? c.email : name;
};

/** Requests waiting for a person, oldest first. */
export function listAssistantAsks(ctx: Ctx): AiRequest[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM assistant_asks WHERE status = 'waiting' AND kind <> 'lookup'
       ORDER BY received_at, id LIMIT 200`,
    )
    .all() as Row[];
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind as AiRequest['kind'],
    assistant: r.assistant,
    contactId: r.contact_id,
    contactName: nameOf(ctx, r.contact_id),
    facts: factsOf(ctx, r),
    receivedAt: r.received_at,
  }));
}

/** Does what was asked for. Returns what it made and what the assistant is told. */
function carryOut(ctx: Ctx, row: Row): { type: Row['result_type']; id: string; answer: string } {
  const from = `Asked through an AI assistant that calls itself “${row.assistant}”.`;
  const key = `ai:${row.id}`;
  if (row.kind === 'booking') {
    const d = JSON.parse(row.details ?? '{}') as Extract<Details, { page: string }>;
    // Refuses when the time has gone: the person then picks another with the customer.
    const b = bookSlot(ctx, {
      page: d.page,
      start: d.start,
      name: d.name,
      email: row.email ?? '',
      ...(d.note === '' ? {} : { note: d.note }),
      sourceRef: key,
    });
    const when = formatBookingTime(b.startsAt, getSettings(ctx)?.timezone ?? 'UTC');
    return {
      type: 'booking',
      id: b.id,
      answer: `Booked: ${b.title}, ${when}. The business emails an invitation to the address given.`,
    };
  }
  if (row.kind === 'quote') {
    const d = JSON.parse(row.details ?? '{}') as Extract<Details, { what: string }>;
    const [firstName, ...rest] = d.name.split(/\s+/);
    const phone = normalizePhone(d.phone);
    const contact = contactForEmail(
      ctx,
      row.email ?? '',
      { firstName, lastName: rest.join(' '), ...(phone === null ? {} : { phone }) },
      'ai_assistant',
    );
    const deal = createDeal(ctx, {
      name: `Quote for ${d.name}`.slice(0, 200),
      contactId: contact.id,
    });
    addNote(ctx, {
      dealId: deal.id,
      contactId: contact.id,
      body: `${from}${d.phone === '' ? '' : ` Phone: ${d.phone}.`}\n\n${d.what}`,
    });
    return {
      type: 'deal',
      id: deal.id,
      answer:
        'The business is looking at this and will contact the customer at the address given. No price is agreed yet.',
    };
  }
  const d = JSON.parse(row.details ?? '{}') as Extract<Details, { text: string }>;
  if (d.ticket !== null) {
    const t = findTicketByNumber(ctx, d.ticket);
    if (t?.contactId == null || t.contactId !== row.contact_id)
      throw notFound('Ticket', String(d.ticket));
    addCustomerMessage(ctx, t.id, { body: d.text, externalId: key });
    return { type: 'ticket', id: t.id, answer: `Added to support request #${String(t.number)}.` };
  }
  const t = createTicket(ctx, {
    subject: d.subject,
    body: d.text,
    contactId: row.contact_id ?? '',
    channel: 'form',
    sourceRef: key,
  });
  return {
    type: 'ticket',
    id: t.id,
    answer: `The team has it as support request #${String(t.number)}. Its answers show on the private page.`,
  };
}

const KIND_WORDS = { booking: 'a booking', quote: 'a quote', support: 'support', lookup: '' };

/** A person's yes or no. A yes does it at once; `message` goes to the assistant with a no. */
export function decideAssistantAsk(
  ctx: Ctx,
  id: string,
  input: { approve: boolean; message?: string | undefined },
): { type: Row['result_type']; id: string } | null {
  const message = parseInput(z.string().trim().max(500), input.message ?? '', 'message');
  return ctx.db.transaction(() => {
    const row = ctx.db
      .prepare(
        "SELECT * FROM assistant_asks WHERE id = ? AND status = 'waiting' AND kind <> 'lookup'",
      )
      .get(id) as Row | undefined;
    if (row === undefined) throw notFound('Waiting request', id);
    const done = input.approve ? carryOut(ctx, row) : null;
    ctx.db
      .prepare(
        `UPDATE assistant_asks SET status = ?, answer = ?, result_type = ?, result_id = ?,
           details = NULL, email = NULL, decided_at = ? WHERE id = ?`,
      )
      .run(
        input.approve ? 'approved' : 'declined',
        done?.answer ??
          `The business said no to this request.${message === '' ? '' : ` It says: ${message}`}`,
        done?.type ?? null,
        done?.id ?? null,
        timestamp(ctx),
        id,
      );
    audit(ctx, {
      action: input.approve ? 'assistant_ask.approved' : 'assistant_ask.declined',
      summary: `Said ${input.approve ? 'yes' : 'no'} to an AI assistant that asked for ${KIND_WORDS[row.kind]}`,
    });
    return done === null ? null : { type: done.type, id: done.id };
  })();
}

/* ------------------------------------------------------------------ answers */

/**
 * Sends the codes asked for and gives the relay the answers that are ready, each encrypted so
 * only the assistant that asked can open it. Run after collecting from the relay.
 */
export async function answerAiVisitors(
  ctx: Ctx,
  email: EmailTransport | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ answered: number }> {
  await sendCodes(ctx, email);
  const conn = getRelayConnection(ctx);
  const rows = ctx.db
    .prepare(
      'SELECT * FROM assistant_asks WHERE answer IS NOT NULL AND reference IS NOT NULL LIMIT 200',
    )
    .all() as Row[];
  if (conn === null || rows.length === 0) return { answered: 0 };
  const now = ctx.now().getTime();
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/ai`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      answers: rows.map((r) => ({
        id: createHash('sha256')
          .update(r.reference ?? '')
          .digest('hex'),
        // What was looked up is private, so it goes soon.
        expiresAt: new Date(now + (r.kind === 'lookup' ? 30 * 60_000 : 14 * DAY_MS)).toISOString(),
        ...sealForLink(r.reference ?? '', AI_ANSWER_INFO, r.answer),
      })),
    }),
  });
  if (!res.ok) {
    throw new SamError(
      'CONFLICT',
      `The relay did not take the answers for AI assistants: ${String(res.status)}`,
    );
  }
  const done = ctx.db.prepare(
    `UPDATE assistant_asks SET answer = NULL,
       reference = CASE WHEN status = 'waiting' THEN reference END WHERE id = ?`,
  );
  ctx.db.transaction(() => {
    for (const r of rows) done.run(r.id);
  })();
  return { answered: rows.length };
}

/** Undecided requests go after 30 days, look-ups after one, and everything after 90. */
export function tidyAiVisitors(ctx: Ctx): void {
  const ago = (days: number) => new Date(ctx.now().getTime() - days * DAY_MS).toISOString();
  ctx.db
    .prepare(
      `UPDATE assistant_asks SET status = 'expired', details = NULL, email = NULL, reference = NULL,
         answer = NULL, decided_at = @now
       WHERE status = 'waiting' AND received_at < CASE kind WHEN 'lookup' THEN @day ELSE @wait END`,
    )
    .run({ now: timestamp(ctx), day: ago(1), wait: ago(WAIT_DAYS) });
  ctx.db.prepare('DELETE FROM assistant_asks WHERE received_at < ?').run(ago(KEEP_DAYS));
  ctx.db.prepare('DELETE FROM assistant_visits WHERE day < ?').run(ago(KEEP_DAYS).slice(0, 10));
}

/* ------------------------------------------------------------------ the report */

export interface AiVisitReport {
  days: number;
  /** Most visits first. */
  visits: { assistant: string; action: string; visits: number; lastDay: string }[];
  requests: {
    id: string;
    kind: Kind;
    assistant: string;
    status: Row['status'];
    receivedAt: string;
    result: { type: 'booking' | 'deal' | 'ticket'; id: string } | null;
  }[];
}

/** Which assistants came by in the last weeks, what for, and what came of it. */
export function aiVisitReport(ctx: Ctx, days = 30): AiVisitReport {
  const back = parseInput(z.number().int().min(1).max(KEEP_DAYS), days, 'number of days');
  const since = new Date(ctx.now().getTime() - back * DAY_MS).toISOString();
  return {
    days: back,
    visits: ctx.db
      .prepare(
        `SELECT assistant, action, sum(visits) AS visits, max(day) AS lastDay FROM assistant_visits
         WHERE day >= ? GROUP BY assistant, action ORDER BY visits DESC, assistant, action LIMIT 200`,
      )
      .all(since.slice(0, 10)) as AiVisitReport['visits'],
    requests: (
      ctx.db
        .prepare(
          'SELECT * FROM assistant_asks WHERE received_at >= ? ORDER BY received_at DESC, id DESC LIMIT 200',
        )
        .all(since) as Row[]
    ).map((r) => ({
      id: r.id,
      kind: r.kind,
      assistant: r.assistant,
      status: r.status,
      receivedAt: r.received_at,
      result:
        r.result_type === null || r.result_id === null
          ? null
          : { type: r.result_type, id: r.result_id },
    })),
  };
}

/* ------------------------------------------------------------------ privacy */

const ABOUT = `(contact_id = @id OR lower(email) IN (SELECT value FROM json_each(@emails)))`;
const about = (id: string, emails: string[]) => ({
  id,
  emails: JSON.stringify(emails.map((e) => e.toLowerCase())),
});

/** What assistants asked for in someone's name, for their data export. Not the secrets. */
export const assistantAsksOf = (
  ctx: Ctx,
  id: string,
  emails: string[],
): Record<string, unknown>[] =>
  ctx.db
    .prepare(
      `SELECT kind, assistant, email, details, status, received_at, decided_at FROM assistant_asks
       WHERE ${ABOUT} ORDER BY received_at`,
    )
    .all(about(id, emails)) as Record<string, unknown>[];

export function eraseAssistantAsks(ctx: Ctx, id: string, emails: string[]): void {
  ctx.db.prepare(`DELETE FROM assistant_asks WHERE ${ABOUT}`).run(about(id, emails));
}
