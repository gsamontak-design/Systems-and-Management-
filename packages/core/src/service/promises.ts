import { ownWords, TALKS, type Said } from '../ai/talks.js';
import { createTask, setTaskDone } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { personName } from '../crm/personName.js';
import { notFound } from '../crm/validation.js';
import { businessDate, businessToday, formatDate } from '../revenue/documents.js';
import { sealedFor } from '../security/sealed.js';
import { getSettings } from '../settings/settings.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { sentences } from '../util/sentences.js';
import { spokenDate } from '../util/spokenDate.js';

/**
 * Promises in what was written: "I'll send the quote tomorrow". SAM shows the sentence and asks;
 * a yes makes a task, and the task closes when the quote, invoice or file goes out. The same for
 * what customers promise, so nobody forgets that Ann would pay on Monday.
 */
export type PromiseWhat = 'quote' | 'invoice' | 'file' | 'call' | 'pay' | 'other';
export interface FoundPromise {
  sentence: string;
  what: PromiseWhat;
  dueOn: string | null;
}

// shortcut: English only; the night reading (ai/night.ts) finds promises in other languages
const DOES =
  'send|email|mail|post|forward|call|ring|phone|get back|come back|let you|check|find out|look into|sort|fix|replace|repair|finish|deliver|drop|bring|pop|come|visit|book|prepare|draw up|put together|write up|update|refund|credit|order|ship|confirm|arrange|have|get|pay|transfer|settle|return|sign|fill|complete|share|upload|text|message|reply|give you|be there|be with you|be round|be over|make (?:the|a|that) payment';
const WILL =
  "(?:i|we)(?:['’]?ll| will| shall|['’]m going to| am going to|['’]re going to| are going to| promise to)";
const ACTIVE = new RegExp(
  `\\b${WILL}\\s+(?:(?:also|definitely|certainly|just|then|now|personally|gladly|make sure to|try to)\\s+)?(?:${DOES})\\b`,
  'i',
);
const PASSIVE =
  /\b(?:you(?:['’]?ll| will) (?:have|get|receive) (?:it|them|the|your|our|my|a|an)\b|(?:quote|estimate|invoice|payment|money|report|contract|parts?|order|documents?|photos?|refund|it) (?:will|['’]?ll) be (?:with you|sent|ready|paid|made|in your|there|done|delivered|transferred))/i;
/** Not a promise: a question, a condition, a refusal, or what always happens. */
const NOT =
  /\?\s*$|\b(?:if|unless|whether|once you|when you|as soon as you|until you|would|could|might|may|maybe|perhaps|never|always|not|won['’]t|don['’]t|can['’]t)\b/i;
const KINDS: [PromiseWhat, RegExp][] = [
  ['pay', /\b(?:pay|paid|payment|transfer|settle|the money)\b/i],
  ['quote', /\b(?:quote|quotation|estimate|proposal)\b/i],
  ['invoice', /\b(?:invoice|bill)\b/i],
  [
    'file',
    /\b(?:file|photo|picture|document|contract|form|list|brochure|catalogue|catalog|report|plan|drawing|certificate|link|details)s?\b/i,
  ],
  ['call', /\b(?:call|ring|phone)\b/i],
];

/** The promises in one message, written on `day` by the business (`us`) or a customer. */
export function promisesIn(text: string, by: 'us' | 'them', day: string): FoundPromise[] {
  return sentences(ownWords(text)).flatMap((sentence) => {
    if (sentence.length > 400 || NOT.test(sentence)) return [];
    if (!ACTIVE.test(sentence) && !PASSIVE.test(sentence)) return [];
    const what = KINDS.find(([k, r]) => r.test(sentence) && (k !== 'pay' || by === 'them'))?.[0] ?? 'other'; // prettier-ignore
    const dueOn = spokenDate(sentence, day);
    // "We will have a look" alone is talk; something to send or a day makes it a promise.
    if (what === 'other' && dueOn === null && !/\b(?:get|come) back|let you know|refund|replace\b/i.test(sentence)) return []; // prettier-ignore
    return [{ sentence, what, dueOn }];
  });
}

export interface Promised {
  id: string;
  by: 'us' | 'them';
  contactId: string;
  contactName: string;
  /** The page it was said on. */
  record: string;
  sentence: string;
  what: PromiseWhat;
  saidAt: string;
  dueOn: string | null;
  /** Asked: waiting for a yes. */
  status: 'asked' | 'open' | 'kept' | 'no';
  taskId: string | null;
  closedBy: string | null;
  late: boolean;
}

export function addPromise(
  ctx: Ctx,
  m: Pick<Said, 'id' | 'record' | 'contactId' | 'at'>,
  by: 'us' | 'them',
  p: FoundPromise,
): boolean {
  if (m.contactId === null || sealedFor(ctx, 'ai', { contactId: m.contactId })) return false;
  // Money someone said will come goes into the forecast at once; the rest waits for a yes.
  const status = by === 'them' && p.what === 'pay' ? 'open' : 'asked';
  return (
    ctx.db
      .prepare(
        `INSERT INTO promises (id, by, contact_id, record, message_id, sentence, what, said_at, due_on, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(ctx.newId(), by, m.contactId, m.record, m.id, p.sentence, p.what, m.at, p.dueOn, status)
      .changes > 0
  );
}

const SEEN = 'promises_seen';
const FIRST_DAYS = 14;

/** Looks through what was said since the last time, and closes what was done. */
export function findPromises(ctx: Ctx): number {
  const since =
    (readMeta(ctx, SEEN) as string | null) ??
    new Date(ctx.now().getTime() - FIRST_DAYS * 86_400_000).toISOString();
  let found = 0;
  let last = since;
  ctx.db.transaction(() => {
    for (const sql of TALKS) {
      const said = ctx.db.prepare(`SELECT * FROM (${sql}) WHERE at >= ?`).all(since) as Said[];
      for (const m of said) {
        if (m.at > last) last = m.at;
        if (m.from === 'ai') continue;
        const by = m.from === 'customer' ? 'them' : 'us';
        for (const p of promisesIn(m.text, by, businessDate(ctx, new Date(m.at)))) {
          if (addPromise(ctx, m, by, p)) found++;
        }
      }
    }
    if (last !== since) writeMeta(ctx, SEEN, last);
  })();
  closeKept(ctx);
  return found;
}

/** What shows that a promise was kept, for each kind. */
const DONE: Partial<Record<PromiseWhat, [string, string]>> = {
  quote: [
    'The quote went out',
    'SELECT 1 FROM quotes WHERE contact_id = @contact AND sent_at >= @at',
  ],
  invoice: [
    'The invoice went out',
    'SELECT 1 FROM invoices WHERE contact_id = @contact AND sent_at >= @at',
  ],
  call: [
    'You called',
    "SELECT 1 FROM events WHERE contact_id = @contact AND type = 'call.logged' AND json_extract(properties, '$.outcome') = 'connected' AND occurred_at >= @at",
  ],
  file: [
    'The file went out',
    `SELECT 1 FROM mail_messages m JOIN mail_conversations c ON c.id = m.conversation_id
     WHERE c.contact_id = @contact AND m.kind = 'out' AND m.attachments <> '[]' AND m.created_at >= @at`,
  ],
};
const PAID = `SELECT 1 FROM payments p JOIN invoices i ON i.id = p.invoice_id
  WHERE i.contact_id = @contact AND p.created_at >= @at`;

function closeKept(ctx: Ctx): void {
  const rows = ctx.db
    .prepare(
      `SELECT p.id, p.by, p.what, p.contact_id AS contact, p.said_at AS at, p.task_id AS task, t.status AS taskStatus
       FROM promises p LEFT JOIN tasks t ON t.id = p.task_id WHERE p.status IN ('asked', 'open')`,
    )
    .all() as {
    id: string;
    by: 'us' | 'them';
    what: PromiseWhat;
    contact: string;
    at: string;
    task: string | null;
    taskStatus: string | null;
  }[];
  for (const r of rows) {
    const [why, sql] =
      r.by === 'us' ? (DONE[r.what] ?? []) : r.what === 'pay' ? ['They paid', PAID] : [];
    const how =
      r.taskStatus === 'done'
        ? 'The task is done'
        : sql !== undefined &&
            ctx.db.prepare(sql).get({ contact: r.contact, at: r.at }) !== undefined
          ? why
          : undefined;
    if (how === undefined) continue;
    close(ctx, r.id, 'kept', how);
    if (r.task !== null && r.taskStatus === 'open') setTaskDone(ctx, r.task, true);
  }
}

const close = (ctx: Ctx, id: string, status: 'kept' | 'no', how: string | null) =>
  ctx.db
    .prepare('UPDATE promises SET status = ?, closed_by = ?, closed_at = ? WHERE id = ?')
    .run(status, how, timestamp(ctx), id);

const SELECT = `SELECT p.id, p.by, p.contact_id AS contactId, p.record, p.sentence, p.what, p.said_at AS saidAt,
    p.due_on AS dueOn, p.status, p.task_id AS taskId, p.closed_by AS closedBy,
    c.first_name AS firstName, c.last_name AS lastName, c.email
  FROM promises p JOIN contacts c ON c.id = p.contact_id`;
type Row = Omit<Promised, 'contactName' | 'late'> & {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
};
const fromRow = (today: string, { firstName, lastName, email, ...r }: Row): Promised => ({
  ...r,
  contactName: personName({ firstName, lastName, email }),
  late: r.dueOn !== null && r.dueOn < today && (r.status === 'asked' || r.status === 'open'),
});

/** What is waiting for a yes or still to be done, the earliest day first, and what was kept lately. */
export function listPromises(ctx: Ctx): { open: Promised[]; kept: Promised[] } {
  const today = businessToday(ctx);
  const get = (where: string) =>
    (ctx.db.prepare(`${SELECT} WHERE ${where}`).all() as Row[]).map((r) => fromRow(today, r));
  return {
    open: get(
      "p.status IN ('asked', 'open') ORDER BY coalesce(p.due_on, '9999'), p.said_at DESC LIMIT 200",
    ),
    kept: get("p.status = 'kept' ORDER BY p.closed_at DESC LIMIT 20"),
  };
}

export function getPromise(ctx: Ctx, id: string): Promised {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Promise', id);
  return fromRow(businessToday(ctx), row);
}

/** A yes: what the business promised becomes a task with that day. */
export function keepPromise(ctx: Ctx, id: string, dueOn?: string | null): Promised {
  const p = getPromise(ctx, id);
  if (p.status !== 'asked') return p;
  const day = dueOn === undefined ? p.dueOn : dueOn;
  ctx.db.transaction(() => {
    const task =
      p.by === 'them'
        ? null
        : createTask(ctx, {
            title: `Promised to ${p.contactName}: ${p.sentence}`.slice(0, 200),
            contactId: p.contactId,
            dueAt: day === null ? null : `${day}T17:00:00.000Z`,
          }).id;
    ctx.db
      .prepare("UPDATE promises SET status = 'open', due_on = ?, task_id = ? WHERE id = ?")
      .run(day, task, id);
  })();
  return getPromise(ctx, id);
}

/** Done, or never a promise. */
export function closePromise(ctx: Ctx, id: string, kept: boolean): void {
  const p = getPromise(ctx, id);
  ctx.db.transaction(() => {
    close(ctx, id, kept ? 'kept' : 'no', kept ? (ctx.actor?.name ?? 'You') : null);
    if (kept && p.taskId !== null && p.status === 'open') setTaskDone(ctx, p.taskId, true);
  })();
}

/** A friendly note about something a customer promised, to read and send. */
export function promiseNote(ctx: Ctx, id: string): string {
  const p = getPromise(ctx, id);
  const first = ctx.db
    .prepare('SELECT first_name FROM contacts WHERE id = ?')
    .pluck()
    .get(p.contactId) as string | null;
  const ask =
    p.what === 'pay'
      ? 'I have not seen it arrive yet. Could you tell me when it will come? If you paid already, thank you, and please ignore this.'
      : 'Did I miss it? If not, when could that work for you?';
  return [
    `Hi ${first ?? 'there'},`,
    `On ${formatDate(p.saidAt.slice(0, 10))} you wrote: “${p.sentence}”`,
    ask,
    `Kind regards,\n${getSettings(ctx)?.businessName ?? ''}`.trim(),
  ].join('\n\n');
}
