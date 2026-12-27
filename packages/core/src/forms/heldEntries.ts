import { z } from 'zod';
import { SamError, isSamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { SamEvent } from '../events/events.js';
import { receiveFormSubmission } from '../inbound/inbound.js';
import { getRelayConnection } from '../relay/relay.js';
import { defaultCurrency } from '../revenue/money.js';
import { formPay } from '../revenue/expectPayment.js';
import { noteRelayCan } from '../relay/relayCan.js';
import { zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { answerWithFiles, decideFormFiles, expectFormFiles, sentFiles } from './formFiles.js';
import { findForm, listForms, type Form } from './forms.js';
import { isBlockedAddress } from './isBlockedAddress.js';

/**
 * Checks on website form entries before they go in: blocked senders, forms that are closed,
 * and entries sent faster than a person can type. Nothing is dropped: an entry that fails is
 * held for a person, who adds it or throws it away.
 */
export type HeldReason = 'blocked' | 'closed' | 'too_fast' | 'incomplete';

/** Quicker than this and a program filled it in. The relay measures it where it can. */
const TOO_FAST_MS = 2000;
const CLOSED = 'This form is closed. Thank you for your interest.';
const WAITING_TASK = 'Check the website form entries that are waiting for you';

/* ------------------------------------------------------------------ closing a form */

/** The moment a form's last day ends, in business time. */
function closesAt(ctx: Ctx, form: Form): Date | null {
  if (form.closeOn === null) return null;
  const [y = 0, m = 0, d = 0] = form.closeOn.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return zonedTime(
    {
      y: next.getUTCFullYear(),
      m: next.getUTCMonth() + 1,
      d: next.getUTCDate(),
      h: 0,
      mi: 0,
    },
    getSettings(ctx)?.timezone ?? 'UTC',
  );
}

export interface FormState {
  closed: boolean;
  /** What visitors see once it is closed. */
  message: string;
  entries: number;
  /** Entries it still takes; null without a limit. */
  left: number | null;
  closesAt: string | null;
}

export function formState(ctx: Ctx, form: Form, at: Date = ctx.now()): FormState {
  const { n } = ctx.db
    .prepare(
      `SELECT count(*) AS n FROM events
       WHERE type = 'form.submitted' AND json_extract(properties, '$.form') = ?`,
    )
    .get(form.id) as { n: number };
  const ends = closesAt(ctx, form);
  const left = form.closeAfter === null ? null : Math.max(0, form.closeAfter - n);
  return {
    closed: form.archivedAt !== null || left === 0 || (ends !== null && at >= ends),
    message: form.closedMessage ?? CLOSED,
    entries: n,
    left,
    closesAt: ends?.toISOString() ?? null,
  };
}

/**
 * Tells the relay which forms close and when, so visitors see the closing message at once. A
 * relay from before this doesn't know the address; late entries are still held here.
 */
export async function publishFormStates(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ forms: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const forms = listForms(ctx, { includeArchived: true }).flatMap((form) => {
    const s = formState(ctx, form);
    const files = s.closed ? [] : form.fields.filter((f) => f.type === 'file').map((f) => f.key);
    const pay = s.closed ? null : formPay(ctx, form.id);
    const price =
      s.closed || form.price === null
        ? null
        : {
            start: form.price.start,
            spreadPercent: form.price.spreadPercent,
            parts: form.price.parts,
            currency: defaultCurrency(ctx),
            book: form.price.bookingSlug,
          };
    if (
      !s.closed &&
      s.left === null &&
      s.closesAt === null &&
      files.length === 0 &&
      pay === null &&
      price === null
    )
      return [];
    return [
      {
        id: form.id,
        left: s.closed ? 0 : s.left,
        closesAt: s.closesAt,
        message: s.message,
        ...(files.length === 0 ? {} : { files }),
        ...(pay === null ? {} : { pay }),
        ...(price === null ? {} : { price }),
      },
    ];
  });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/forms`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ forms }),
  });
  if (!res.ok && res.status !== 404) {
    throw new SamError('CONFLICT', `The relay did not take the forms: ${String(res.status)}`);
  }
  noteRelayCan(ctx, res.ok ? await res.json().catch(() => null) : null);
  return { forms: forms.length };
}

/* ------------------------------------------------------------------ blocked senders */

const blockSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((a) => a.replace(/^@/, ''))
  .pipe(
    z
      .string()
      .max(254)
      .regex(
        /^([^\s@<>]+@)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
        'type an email address (ann@example.com) or the part after the @ (example.com)',
      ),
  );

export function listBlockedSenders(ctx: Ctx): { address: string; createdAt: string }[] {
  return ctx.db
    .prepare('SELECT address, created_at AS createdAt FROM blocked_senders ORDER BY address')
    .all() as { address: string; createdAt: string }[];
}

export function blockSender(ctx: Ctx, address: unknown): string {
  const v = parseInput(blockSchema, address, 'address to block');
  ctx.db
    .prepare('INSERT OR IGNORE INTO blocked_senders (address, created_at) VALUES (?, ?)')
    .run(v, timestamp(ctx));
  return v;
}

export function unblockSender(ctx: Ctx, address: string): void {
  ctx.db.prepare('DELETE FROM blocked_senders WHERE address = ?').run(address);
}

/* ------------------------------------------------------------------ held entries */

export interface HeldEntry {
  id: string;
  formId: string;
  formName: string;
  email: string | null;
  reason: HeldReason;
  detail: string | null;
  /** The answers, by the question's own words. */
  answers: { question: string; answer: string }[];
  receivedAt: string;
}

interface HeldRow {
  id: string;
  form_id: string;
  email: string | null;
  reason: HeldReason;
  detail: string | null;
  fields: string;
  source_key: string;
  received_at: string;
  decision: string | null;
}

interface FormEntry {
  formId: string;
  fields: Record<string, string>;
  at: Date;
  key: string;
  /** Files that came with it, as the relay named them. */
  files?: unknown;
}

/** Every email address among the answers. */
const emailsIn = (fields: Record<string, string>): string[] =>
  Object.values(fields).flatMap((v) => normalizeEmail(v) ?? []);

function reasonToHold(ctx: Ctx, form: Form | null, entry: FormEntry): HeldReason | null {
  const blocked = listBlockedSenders(ctx).map((b) => b.address);
  if (emailsIn(entry.fields).some((e) => isBlockedAddress(e, blocked))) return 'blocked';
  const took = entry.fields._took;
  if (took !== undefined && !(Number(took) >= TOO_FAST_MS)) return 'too_fast';
  return form !== null && formState(ctx, form, entry.at).closed ? 'closed' : null;
}

function hold(ctx: Ctx, entry: FormEntry, reason: HeldReason, detail: string | null): void {
  const { changes } = ctx.db
    .prepare(
      `INSERT OR IGNORE INTO held_entries (id, form_id, email, reason, detail, fields, source_key, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      entry.formId,
      emailsIn(entry.fields)[0] ?? null,
      reason,
      detail,
      JSON.stringify(entry.fields),
      entry.key,
      entry.at.toISOString(),
    );
  // Blocked senders were blocked to be left alone; anything else needs someone to look.
  if (changes === 0 || reason === 'blocked') return;
  const asked = ctx.db
    .prepare("SELECT 1 FROM tasks WHERE title = ? AND status = 'open'")
    .get(WAITING_TASK);
  if (asked === undefined) {
    createTask(ctx, {
      title: WAITING_TASK,
      details: 'Open Marketing, Forms. Add each entry or throw it away.',
      priority: 'high',
    });
  }
}

/**
 * A form entry from the website: saved like any other, or held for a person when something is
 * wrong with it (then the answer is null). Safe to repeat with the same key.
 */
export function receiveFormEntry(ctx: Ctx, sent: FormEntry): SamEvent | null {
  return ctx.db.transaction(() => {
    const files = sentFiles(sent.files);
    const form = findForm(ctx, sent.formId);
    const entry = { ...sent, fields: answerWithFiles(form, sent.fields, files) };
    const saved = ctx.db
      .prepare('SELECT 1 FROM events WHERE idempotency_key = ?')
      .get(`form:${entry.key}`);
    if (saved === undefined) {
      const reason = reasonToHold(ctx, form, entry);
      if (reason !== null) {
        hold(ctx, entry, reason, null);
        expectFormFiles(ctx, entry, files, null);
        return null;
      }
    }
    try {
      const event = ctx.db.transaction(() => receiveFormSubmission(ctx, entry))();
      expectFormFiles(ctx, entry, files, event.contactId);
      return event;
    } catch (error) {
      if (!isSamError(error, 'VALIDATION')) throw error;
      hold(ctx, entry, 'incomplete', error.message);
      expectFormFiles(ctx, entry, files, null);
      return null;
    }
  })();
}

function getHeld(ctx: Ctx, id: string): HeldRow {
  const row = ctx.db
    .prepare('SELECT * FROM held_entries WHERE id = ? AND decision IS NULL')
    .get(id) as HeldRow | undefined;
  if (row === undefined) throw notFound('Waiting form entry', id);
  return row;
}

/** Entries waiting for a person, newest first. */
export function listHeldEntries(ctx: Ctx): HeldEntry[] {
  const rows = ctx.db
    .prepare(
      'SELECT * FROM held_entries WHERE decision IS NULL ORDER BY received_at DESC, id DESC LIMIT 200',
    )
    .all() as HeldRow[];
  return rows.map((r) => {
    const form = findForm(ctx, r.form_id);
    const labels = new Map(
      form?.fields.flatMap((f) => [
        [f.key, f.label],
        [`${f.key}[]`, f.label],
      ]),
    );
    const fields = JSON.parse(r.fields) as Record<string, string>;
    return {
      id: r.id,
      formId: r.form_id,
      formName: form?.name ?? r.form_id,
      email: r.email,
      reason: r.reason,
      detail: r.detail,
      answers: Object.entries(fields)
        .filter(([k, v]) => !k.startsWith('_') && v.trim() !== '')
        .map(([k, v]) => ({ question: labels.get(k) ?? k, answer: v.replaceAll('\n', ', ') })),
      receivedAt: r.received_at,
    };
  });
}

/** A person's decision. Either way the held copy of the answers is cleared. */
export function decideHeldEntry(ctx: Ctx, id: string, add: boolean): void {
  ctx.db.transaction(() => {
    const row = getHeld(ctx, id);
    let contactId: string | null = null;
    if (add) {
      if (row.email === null) {
        throw new SamError(
          'VALIDATION',
          'This entry has no email address, so SAM cannot make a contact from it. Copy what you need, then throw it away.',
        );
      }
      const event = receiveFormSubmission(ctx, {
        formId: row.form_id,
        fields: JSON.parse(row.fields) as Record<string, string>,
        at: new Date(row.received_at),
        key: row.source_key,
        accept: true,
      });
      contactId = event.contactId;
    }
    decideFormFiles(ctx, row.source_key, contactId);
    ctx.db
      .prepare(
        `UPDATE held_entries SET decision = ?, decided_at = ?, fields = '{}', email = NULL, detail = NULL
         WHERE id = ?`,
      )
      .run(add ? 'added' : 'thrown_away', timestamp(ctx), id);
  })();
}

/** What a person's held entries say, for a copy of their data. */
export function heldEntriesOf(ctx: Ctx, emails: readonly string[]): Record<string, unknown>[] {
  const of = ctx.db.prepare('SELECT * FROM held_entries WHERE email = ? ORDER BY received_at');
  return emails.flatMap((e) => of.all(e) as Record<string, unknown>[]);
}

/** Forgets a person's held entries when they are erased. */
export function eraseHeldEntries(ctx: Ctx, emails: readonly string[]): void {
  const of = ctx.db.prepare('SELECT source_key FROM held_entries WHERE email = ?').pluck();
  for (const e of emails) {
    for (const key of of.all(e) as string[]) decideFormFiles(ctx, key, null);
    ctx.db.prepare('DELETE FROM held_entries WHERE email = ?').run(e);
  }
}
