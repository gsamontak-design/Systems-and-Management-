import { z } from 'zod';
import { nightFindings } from '../ai/night.js';
import { whoWaits } from '../channels/whoWaits.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { cashFlow } from '../revenue/cashFlow.js';
import { toHomeCents } from '../revenue/currency.js';
import { businessToday, formatDate } from '../revenue/documents.js';
import { invoiceLabel, listInvoices } from '../revenue/invoices.js';
import { formatMoney } from '../revenue/money.js';
import { listAccountChecks } from '../revenue/payShield.js';
import { listPromises } from '../service/promises.js';
import { formatWaited } from '../util/formatWaited.js';

/**
 * The morning list: at most seven lines, what costs the most money or keeps somebody waiting the
 * longest first. Every line says why, shows where that is from, and has one button. It is worked
 * out from the records each time it is opened, so it is never out of date. "Not useful" puts a
 * line away and lets lines of that kind count for less.
 */
const MOST = 7;
const AWAY_DAYS = 30;

export interface MorningLine {
  /** The same for the same thing, e.g. "late:01J…". */
  line: string;
  kind: string;
  title: string;
  why: string;
  /** The page that proves it. */
  path: string;
  button: { label: string; op?: string; args?: Record<string, unknown>; confirm?: string };
}
type Scored = MorningLine & { score: number };

/** Somebody waiting counts as this much money an hour, up to a day and a half's worth. */
const HOUR = 20;
const waited = (hours: number) => Math.min(hours, 36) * HOUR;

export function morningList(ctx: Ctx, userId: string): MorningLine[] {
  const today = businessToday(ctx);
  const home = (cents: number, currency: string) => (toHomeCents(ctx, cents, currency) ?? cents) / 100; // prettier-ignore
  const all: Scored[] = [];

  const { open: promises } = listPromises(ctx);
  const payLater = new Set<string>();
  for (const p of promises) {
    if (p.by === 'them' && p.what === 'pay' && !p.late) payLater.add(p.contactId);
    if (p.status === 'asked' && p.by === 'us') {
      all.push({
        line: `promise:${p.id}`,
        kind: 'promise',
        title: `Did you promise this to ${p.contactName}?`,
        why: `“${p.sentence}”${p.dueOn === null ? '' : `, for ${formatDate(p.dueOn)}`}`,
        path: p.record,
        button: { label: 'Yes, make a task', op: 'keepPromise', args: { id: p.id } },
        score: p.dueOn !== null && p.dueOn <= today ? 400 : 150,
      });
    } else if (p.late || (p.dueOn === today && p.by === 'us')) {
      all.push({
        line: `promise:${p.id}`,
        kind: 'promise',
        title: p.by === 'us' ? `You promised ${p.contactName} something for today or before` : `${p.contactName} did not do what they said yet`, // prettier-ignore
        why: `“${p.sentence}”, for ${formatDate(p.dueOn ?? '')}`,
        path: p.record,
        button: { label: p.by === 'us' ? 'See the promise' : 'Write a friendly note' },
        score: 500,
      });
    }
  }
  for (const l of all) if (l.button.op === undefined) l.path = 'promises';

  for (const i of listInvoices(ctx, { status: 'open', overdue: true })) {
    // They said when they will pay, and that day is still to come.
    if (i.contactId !== null && payLater.has(i.contactId)) continue;
    all.push({
      line: `late:${i.id}`,
      kind: 'late invoice',
      title: `${invoiceLabel(i)} is late: ${formatMoney(i.balanceCents, i.currency)}`,
      why: `It was due on ${formatDate(i.dueDate ?? '')}`,
      path: `money/${i.id}`,
      button:
        i.contactId === null
          ? { label: 'Open the invoice' }
          : {
              label: 'Send a reminder',
              op: 'sendPaymentReminder',
              args: { id: i.id },
              confirm: `Email a friendly reminder about ${invoiceLabel(i)} now?`,
            },
      score: home(i.balanceCents, i.currency),
    });
  }

  for (const w of whoWaits(ctx)) {
    all.push({
      line: `waits:${w.path}:${w.since}`,
      kind: 'waiting',
      title: `${w.name} waits for an answer`,
      why: `${formatWaited(w.waitedMinutes)}: “${w.preview.slice(0, 120)}”`,
      path: w.path,
      button: { label: 'Answer' },
      score: waited(w.waitedMinutes / 60),
    });
  }

  const quotes = ctx.db
    .prepare(
      `SELECT id, number, title, total_cents AS cents, currency, sent_at AS sentAt FROM quotes
       WHERE status = 'sent' AND sent_at < ? ORDER BY total_cents DESC LIMIT 10`,
    )
    .all(new Date(ctx.now().getTime() - 3 * 86_400_000).toISOString()) as {
    id: string;
    number: number;
    title: string;
    cents: number;
    currency: string;
    sentAt: string;
  }[];
  for (const q of quotes) {
    all.push({
      line: `quote:${q.id}`,
      kind: 'quote',
      title: `No answer yet on quote Q-${String(q.number)}: ${formatMoney(q.cents, q.currency)}`,
      why: `“${q.title}”, sent on ${formatDate(q.sentAt.slice(0, 10))}`,
      path: `quotes/${q.id}`,
      button: { label: 'Open the quote' },
      // Not yours yet, so it counts for a part.
      score: home(q.cents, q.currency) * 0.3,
    });
  }

  for (const a of listAccountChecks(ctx).filter((x) => x.state === 'waiting')) {
    all.push({
      line: `account:${a.id}`,
      kind: 'bank account',
      title: `Call ${a.payee} before you pay them`,
      why: 'Their bill has another bank account than before',
      path: 'payment-shield',
      button: { label: 'See the number to call' },
      score: 2000,
    });
  }

  const cash = cashFlow(ctx);
  if (cash.belowLimit && cash.lowest !== null) {
    all.push({
      line: `cash:${today.slice(0, 7)}`,
      kind: 'cash',
      title: 'Money may run short',
      why: `In the week of ${formatDate(cash.lowest.from)} you may have ${formatMoney(cash.lowest.balanceCents, cash.currency)}`,
      path: 'cash-flow',
      button: { label: 'See the forecast' },
      score: 3000,
    });
  }

  for (const f of nightFindings(ctx)) {
    // Late invoices are in the list already, with the same button.
    if (f.kind === 'reminder') continue;
    all.push({
      line: `night:${f.id}`,
      kind: f.kind,
      title: f.title,
      why: f.proof.split('\n')[0] ?? '',
      path: f.path,
      button: { label: 'Look at it' },
      score: NIGHT[f.kind] ?? 100,
    });
  }

  const marks = ctx.db
    .prepare('SELECT line, kind, useful, at FROM morning_marks WHERE user_id = ?')
    .all(userId) as { line: string; kind: string; useful: 0 | 1; at: string }[];
  const since = new Date(ctx.now().getTime() - AWAY_DAYS * 86_400_000).toISOString();
  const away = new Set(marks.filter((m) => m.useful === 0 && m.at > since).map((m) => m.line));
  const weight = (kind: string) => {
    const mine = marks.filter((m) => m.kind === kind);
    const good = mine.filter((m) => m.useful === 1).length;
    // Three times "not useful" in a row more than halves it; it never goes to nothing.
    return (good + 3) / (mine.length + 3);
  };
  return all
    .filter((l) => !away.has(l.line))
    .map((l) => ({ ...l, score: l.score * weight(l.kind) }))
    .sort((a, b) => b.score - a.score || a.line.localeCompare(b.line))
    .slice(0, MOST)
    .map(({ score: _, ...l }) => l);
}
const NIGHT: Record<string, number> = {
  unhappy: 700,
  question: 400,
  buy: 400,
  prepare: 250,
  contract: 250,
  date: 200,
  quiet: 120,
  twice: 30,
  wrong: 20,
};

const markSchema = z
  .object({
    line: z.string().min(1).max(200),
    kind: z.string().min(1).max(40),
    useful: z.boolean(),
  })
  .strict();

/** Somebody pressed the button of a line, or said it was not useful. */
export function markMorning(ctx: Ctx, userId: string, input: unknown): void {
  const v = parseInput(markSchema, input, 'mark');
  ctx.db
    .prepare(
      `INSERT INTO morning_marks (user_id, line, kind, useful, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, line) DO UPDATE SET useful = excluded.useful, at = excluded.at`,
    )
    .run(userId, v.line, v.kind, Number(v.useful), timestamp(ctx));
}
