import { z } from 'zod';
import { getContact, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getSegment, segmentMembers } from '../crm/segments.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { marketingApprovalOn } from '../marketing/contentApprovals.js';
import { defaultCurrency } from '../revenue/money.js';
import { getSettings } from '../settings/settings.js';
import { can, type User } from '../team/users.js';
import { textParts } from '../util/textParts.js';
import { RetryLater } from '../workflows/actions.js';
import { ageQuestion, getAgeCheck, isOldEnough, minAgeSchema, noteAgeAsked } from './ageCheck.js';
import { sendBlocker } from './consent.js';
import {
  MAX_TEXT,
  OPT_OUT,
  quietHoursEnd,
  sendSms,
  type SmsTransport,
  type WhatsAppTemplate,
} from './sms.js';
import { fieldValues, fillFields } from './templates.js';

/**
 * One text, or one approved WhatsApp template, to everyone in a list who agreed to it. It goes
 * out bit by bit in the background, never at night, once to each number, and can be paused or
 * stopped at any time. Who didn't get it, and why, is kept with it.
 */
type Via = 'sms' | 'whatsapp';
export const TEXT_CAMPAIGN_STATUSES = ['draft', 'sending', 'paused', 'stopped', 'done'] as const;
export type TextCampaignStatus = (typeof TEXT_CAMPAIGN_STATUSES)[number];

export interface TextCampaign {
  id: string;
  name: string;
  via: Via;
  /** What is sent; for WhatsApp the approved words, with their gaps. */
  body: string;
  template: ChosenTemplate | null;
  segmentId: string | null;
  segmentName: string | null;
  minAge: number | null;
  /** It asks people their age, instead of only writing to who confirmed it. */
  asksAge: boolean;
  status: TextCampaignStatus;
  /** Why it was paused by itself. */
  problem: string | null;
  createdBy: string | null;
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ChosenTemplate {
  id: string;
  name: string;
  language: string;
  /** What goes in each gap; may use personal fields. */
  variables: Record<string, string>;
}

const MAX_PEOPLE = 10_000;
/** Sent in one go of the background job, so stopping works within seconds. */
const BATCH = 30;
/** After so many failures in a row something is wrong with the account, not the numbers. */
const GIVE_UP_AFTER = 5;
const DAY = 86_400_000;
/** Replies and STOPs in the week after someone got it count for the campaign. */
const RESULT_DAYS = 7;

interface Row {
  id: string;
  name: string;
  via: Via;
  body: string;
  template: string | null;
  segment_id: string | null;
  segment_name: string | null;
  min_age: number | null;
  asks_age: number;
  status: TextCampaignStatus;
  problem: string | null;
  created_by: string | null;
  started_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const fromRow = (r: Row): TextCampaign => ({
  id: r.id,
  name: r.name,
  via: r.via,
  body: r.body,
  template: r.template === null ? null : (JSON.parse(r.template) as ChosenTemplate),
  segmentId: r.segment_id,
  segmentName: r.segment_name,
  minAge: r.min_age,
  asksAge: r.asks_age === 1,
  status: r.status,
  problem: r.problem,
  createdBy: r.created_by,
  startedBy: r.started_by,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

const SELECT = `SELECT c.*, s.name AS segment_name FROM text_campaigns c
  LEFT JOIN segments s ON s.id = c.segment_id`;

export function getTextCampaign(ctx: Ctx, id: string): TextCampaign {
  const row = ctx.db.prepare(`${SELECT} WHERE c.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Text campaign', id);
  return fromRow(row);
}

export function listTextCampaigns(ctx: Ctx): TextCampaign[] {
  return (
    ctx.db.prepare(`${SELECT} ORDER BY c.created_at DESC, c.id DESC LIMIT 200`).all() as Row[]
  ).map(fromRow);
}

const inputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    via: z.enum(['sms', 'whatsapp']),
    segmentId: z.string().min(1),
    /** The words of a text. WhatsApp uses a template instead. */
    body: z.string().trim().max(MAX_TEXT).optional(),
    template: z
      .object({
        id: z.string().min(1),
        name: z.string().max(300),
        language: z.string().max(20),
        body: z.string().min(1).max(5000),
        variables: z.record(z.string().regex(/^\w{1,40}$/), z.string().trim().max(500)),
      })
      .strict()
      .optional(),
    minAge: minAgeSchema.nullable().optional(),
    asksAge: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, c) => {
    const wrong = (message: string) => {
      c.addIssue({ code: 'custom', message });
    };
    if (v.asksAge === true) {
      if (v.via !== 'sms') wrong('ask people their age by text (SMS)');
      if (typeof v.minAge !== 'number') wrong('choose the age to ask about');
    } else if (v.via === 'sms' && (v.body ?? '') === '') wrong('write the text first');
    if (v.via === 'whatsapp' && v.template === undefined) wrong('choose an approved template');
  });
export type TextCampaignInput = z.input<typeof inputSchema>;

/** Makes a draft, or changes one (`id`). Nothing is sent until someone starts it. */
export function saveTextCampaign(ctx: Ctx, input: TextCampaignInput, id?: string): TextCampaign {
  const v = parseInput(inputSchema, input, 'text campaign');
  getSegment(ctx, v.segmentId);
  if (id !== undefined && getTextCampaign(ctx, id).status !== 'draft') {
    throw new SamError('CONFLICT', 'This campaign has started, so it can no longer be changed');
  }
  const { body: templateBody, ...template } = v.template ?? { body: '' };
  const body =
    v.asksAge === true
      ? ageQuestion(v.minAge ?? 18, getSettings(ctx)?.businessName ?? '')
      : v.via === 'sms'
        ? (v.body ?? '')
        : templateBody;
  const values = {
    id: id ?? ctx.newId(),
    name: v.name,
    via: v.via,
    body,
    template: v.via === 'whatsapp' ? JSON.stringify(template) : null,
    segmentId: v.segmentId,
    minAge: v.minAge ?? null,
    asksAge: Number(v.asksAge ?? false),
    by: ctx.actor?.name ?? null,
    at: timestamp(ctx),
  };
  ctx.db
    .prepare(
      `INSERT INTO text_campaigns (id, name, via, body, template, segment_id, min_age, asks_age, status, created_by, created_at)
       VALUES (@id, @name, @via, @body, @template, @segmentId, @minAge, @asksAge, 'draft', @by, @at)
       ON CONFLICT(id) DO UPDATE SET name = @name, via = @via, body = @body, template = @template,
         segment_id = @segmentId, min_age = @minAge, asks_age = @asksAge`,
    )
    .run(values);
  return getTextCampaign(ctx, values.id);
}

/** Deletes a draft, or one that is over with its results. */
export function deleteTextCampaign(ctx: Ctx, id: string): void {
  const { status } = getTextCampaign(ctx, id);
  if (status === 'sending' || status === 'paused') {
    throw new SamError('CONFLICT', 'Stop the campaign first');
  }
  ctx.db.prepare('DELETE FROM text_campaigns WHERE id = ?').run(id);
}

/** What one person would get: the words, and for WhatsApp what goes in the gaps. */
function wordsFor(
  ctx: Ctx,
  c: TextCampaign,
  contact: Contact,
): { text: string; variables: Record<string, string> | null; problem: string | null } {
  const values = fieldValues(ctx, contact, getSettings(ctx)?.businessName ?? '');
  if (c.template === null) {
    const text = fillFields(c.body, values).trim();
    const whole = text.includes(OPT_OUT) ? text : `${text}\n${OPT_OUT}`;
    return {
      text: whole,
      variables: null,
      problem:
        text === ''
          ? 'the text would be empty'
          : whole.length > MAX_TEXT
            ? `the text would be longer than ${String(MAX_TEXT)} characters`
            : null,
    };
  }
  // WhatsApp takes no line breaks and no empty gaps.
  const variables = Object.fromEntries(
    Object.entries(c.template.variables).map(([k, v]) => [
      k,
      fillFields(v, values).replace(/\s+/g, ' ').trim(),
    ]),
  );
  const gaps = [...c.body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1] ?? '');
  return {
    text: c.body.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => variables[k] ?? ''),
    variables,
    problem: gaps.some((g) => (variables[g] ?? '') === '')
      ? 'a gap in the template would be empty for them'
      : null,
  };
}

function blockedBecause(ctx: Ctx, c: TextCampaign, contact: Contact): string | null {
  const blocker = sendBlocker(ctx, contact.id, c.via, 'marketing');
  if (blocker !== null) return blocker;
  if (c.minAge === null) return null;
  const old = isOldEnough(ctx, contact.id, c.minAge);
  if (!c.asksAge) return old ? null : `they haven't confirmed being ${String(c.minAge)} or over`;
  if (old) return 'they already confirmed their age';
  const check = getAgeCheck(ctx, contact.id);
  return check?.status === 'refused' && check.minAge <= c.minAge
    ? 'they said they are younger'
    : null;
}

/** Everyone in the list, with why they won't get it (or null). Each number counts once. */
function* audience(ctx: Ctx, c: TextCampaign) {
  if (c.segmentId === null) throw new SamError('CONFLICT', 'The list was deleted. Choose another.');
  const numbers = new Set<string>();
  let after: string | undefined;
  let count = 0;
  do {
    const page = segmentMembers(ctx, c.segmentId, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
    for (const contact of page.items) {
      if (++count > MAX_PEOPLE) {
        throw new SamError(
          'VALIDATION',
          `This list has more than ${String(MAX_PEOPLE)} people. Split it into smaller lists.`,
        );
      }
      const words = wordsFor(ctx, c, contact);
      let reason = blockedBecause(ctx, c, contact) ?? words.problem;
      if (reason === null && contact.phone !== null) {
        if (numbers.has(contact.phone)) reason = 'someone else in the list has the same number';
        numbers.add(contact.phone);
      }
      yield { contact, words, reason };
    }
    after = page.nextCursor ?? undefined;
  } while (after !== undefined);
}

const PRICES = 'text_prices';
const priceSchema = z
  .object({
    /** What one part of a text, and one WhatsApp message, costs in the business's currency. */
    sms: z.number().positive().max(100).nullable(),
    whatsapp: z.number().positive().max(100).nullable(),
  })
  .strict();
export type TextPrices = z.infer<typeof priceSchema>;

export function textPrices(ctx: Ctx): TextPrices {
  const saved = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(PRICES) as string | undefined;
  return saved === undefined ? { sms: null, whatsapp: null } : priceSchema.parse(JSON.parse(saved));
}

/** The prices on the business's own Twilio bill. SAM can't know them, so a person types them. */
export function saveTextPrices(ctx: Ctx, input: TextPrices): TextPrices {
  const v = parseInput(priceSchema, input, 'prices');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(PRICES, JSON.stringify(v));
  return v;
}

export interface TextPreview {
  /** In the list, and how many of them get it. */
  people: number;
  willGet: number;
  blocked: { reason: string; people: number }[];
  /** As the first person who gets it will read it. */
  example: { name: string; text: string } | null;
  /** The longest one: its characters, the parts it is sent as, and whether it needs emoji letters. */
  length: number;
  parts: number;
  unicode: boolean;
  /** All parts (or WhatsApp messages) together. */
  units: number;
  /** Null until a price is filled in. */
  costCents: number | null;
  currency: string;
  /** Set when it is night for the customers: sending starts then. */
  waitsUntil: string | null;
  /** The template doesn't tell people how to stop. */
  noOptOut: boolean;
}

const tally = (counts: Map<string, number>) =>
  [...counts]
    .map(([reason, people]) => ({ reason, people }))
    .sort((a, b) => b.people - a.people || a.reason.localeCompare(b.reason));

export function previewTextCampaign(ctx: Ctx, id: string): TextPreview {
  const c = getTextCampaign(ctx, id);
  const blocked = new Map<string, number>();
  const out = { people: 0, willGet: 0, length: 0, parts: 0, unicode: false, units: 0 };
  let example: TextPreview['example'] = null;
  for (const { contact, words, reason } of audience(ctx, c)) {
    out.people += 1;
    if (reason !== null) {
      blocked.set(reason, (blocked.get(reason) ?? 0) + 1);
      continue;
    }
    out.willGet += 1;
    example ??= {
      name:
        [contact.firstName, contact.lastName].filter((n) => n !== null).join(' ') ||
        (contact.phone ?? ''),
      text: words.text,
    };
    const size = textParts(words.text);
    out.units += c.via === 'whatsapp' ? 1 : size.parts;
    out.unicode ||= size.unicode;
    if (size.length > out.length) Object.assign(out, { length: size.length });
    out.parts = Math.max(out.parts, c.via === 'whatsapp' ? 1 : size.parts);
  }
  const price = textPrices(ctx)[c.via];
  return {
    ...out,
    blocked: tally(blocked),
    example,
    costCents: price === null ? null : Math.round(out.units * price * 100),
    currency: defaultCurrency(ctx),
    waitsUntil: quietHoursEnd(ctx)?.toISOString() ?? null,
    noOptOut: c.via === 'whatsapp' && !/\bstop\b/i.test(c.body),
  };
}

/** The approved WhatsApp templates that may go to a list. */
export async function campaignTemplates(transport: SmsTransport): Promise<WhatsAppTemplate[]> {
  if (transport.templates === undefined) {
    throw new SamError(
      'CONFLICT',
      'WhatsApp templates are read from your own Twilio account, which is not there in a practice copy.',
    );
  }
  return transport.templates();
}

const usable = (t: WhatsAppTemplate) =>
  t.status === 'approved' && t.category?.toUpperCase() !== 'AUTHENTICATION';

/** Starts sending. Who gets it is fixed now; permission is checked again for each person. */
export async function startTextCampaign(
  ctx: Ctx,
  transport: SmsTransport,
  id: string,
  user: User,
): Promise<TextCampaign> {
  const c = getTextCampaign(ctx, id);
  if (c.status !== 'draft') throw new SamError('CONFLICT', 'This campaign has started already');
  if (marketingApprovalOn(ctx) && !can(user, 'configure')) {
    throw new SamError(
      'CONFLICT',
      'Marketing has to be approved here first. Ask an owner or admin to start this campaign.',
    );
  }
  if (c.template !== null) {
    const wanted = c.template.id;
    const now = (await campaignTemplates(transport)).find((t) => t.id === wanted);
    if (now === undefined || !usable(now) || now.body !== c.body) {
      throw new SamError(
        'CONFLICT',
        now === undefined || !usable(now)
          ? `WhatsApp has not approved "${c.template.name}" (it says: ${now?.status ?? 'not found'}).`
          : 'The template was changed since you chose it. Choose it again.',
      );
    }
  }
  return ctx.db.transaction(() => {
    const insert = ctx.db.prepare(
      `INSERT INTO text_campaign_people (campaign_id, contact_id, status, reason, done_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const at = timestamp(ctx);
    let waiting = 0;
    // All read first: a list can't be read while its results are written.
    for (const { contact, reason } of [...audience(ctx, c)]) {
      if (reason === null) waiting += 1;
      insert.run(
        id,
        contact.id,
        reason === null ? 'waiting' : 'skipped',
        reason,
        reason === null ? null : at,
      );
    }
    if (waiting === 0) {
      throw new SamError(
        'VALIDATION',
        'Nobody in this list can get it. See the reasons in the preview.',
      );
    }
    // Two people pressing Start at once: only the first counts.
    const done = ctx.db
      .prepare(
        "UPDATE text_campaigns SET status = 'sending', started_by = ?, started_at = ? WHERE id = ? AND status = 'draft'",
      )
      .run(user.name, at, id);
    if (done.changes === 0) throw new SamError('CONFLICT', 'This campaign has started already');
    return getTextCampaign(ctx, id);
  })();
}

/** Holds, goes on with or ends a campaign. Texts already sent can't be taken back. */
export function changeTextCampaign(
  ctx: Ctx,
  id: string,
  to: 'pause' | 'resume' | 'stop',
): TextCampaign {
  const { status } = getTextCampaign(ctx, id);
  const from = { pause: ['sending'], resume: ['paused'], stop: ['sending', 'paused'] }[to];
  if (!from.includes(status)) {
    throw new SamError(
      'CONFLICT',
      `This campaign can't be ${to === 'stop' ? 'stopped' : `${to}d`} now`,
    );
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE text_campaigns SET status = ?, problem = NULL, finished_at = ? WHERE id = ?')
      .run(
        { pause: 'paused', resume: 'sending', stop: 'stopped' }[to],
        to === 'stop' ? timestamp(ctx) : null,
        id,
      );
    if (to === 'stop') {
      ctx.db
        .prepare(
          "UPDATE text_campaign_people SET status = 'skipped', reason = 'the campaign was stopped', done_at = ? WHERE campaign_id = ? AND status = 'waiting'",
        )
        .run(timestamp(ctx), id);
    }
  })();
  return getTextCampaign(ctx, id);
}

/** Sends the next ones of every running campaign. */
export async function sendDueTexts(ctx: Ctx, transport: SmsTransport): Promise<number> {
  let sent = 0;
  const running = ctx.db
    .prepare("SELECT id FROM text_campaigns WHERE status = 'sending' ORDER BY started_at, id")
    .pluck()
    .all() as string[];
  for (const id of running) {
    if (quietHoursEnd(ctx) !== null) return sent;
    sent += await sendSome(ctx, transport, id);
  }
  return sent;
}

async function sendSome(ctx: Ctx, transport: SmsTransport, id: string): Promise<number> {
  const people = ctx.db
    .prepare(
      "SELECT contact_id FROM text_campaign_people WHERE campaign_id = ? AND status = 'waiting' ORDER BY contact_id LIMIT ?",
    )
    .pluck()
    .all(id, BATCH) as string[];
  const mark = ctx.db.prepare(
    `UPDATE text_campaign_people SET status = ?, reason = ?, message_id = ?, done_at = ?
     WHERE campaign_id = ? AND contact_id = ?`,
  );
  let sent = 0;
  let failures = 0;
  for (const contactId of people) {
    // Paused or stopped in the meantime.
    const c = getTextCampaign(ctx, id);
    if (c.status !== 'sending') return sent;
    // Their row went with an erased or merged contact.
    const still = ctx.db
      .prepare('SELECT 1 FROM text_campaign_people WHERE campaign_id = ? AND contact_id = ?')
      .get(id, contactId);
    if (still === undefined) continue;
    const contact = getContact(ctx, contactId);
    const { text, variables, problem } = wordsFor(ctx, c, contact);
    const reason = blockedBecause(ctx, c, contact) ?? problem;
    const done = (status: string, why: string | null, messageId: string | null) =>
      mark.run(status, why, messageId, timestamp(ctx), id, contactId);
    if (reason !== null) {
      done('skipped', reason, null);
      continue;
    }
    const key = `textcampaign:${id}:${contactId}`;
    try {
      const m = await sendSms(ctx, transport, {
        contactId,
        text: c.template === null ? c.body : text,
        via: c.via,
        idempotencyKey: key,
        ...(c.template === null || variables === null
          ? {}
          : { template: { id: c.template.id, variables } }),
      });
      if (m.status === 'sent') {
        sent += 1;
        failures = 0;
        done('sent', null, m.id);
        if (c.asksAge && c.minAge !== null) noteAgeAsked(ctx, contactId, c.minAge);
      } else if (m.status === 'suppressed') done('skipped', m.statusReason, m.id);
      // SAM was closed while it was being sent: maybe they got it, so it isn't sent again.
      else done('failed', 'SAM was closed while sending, so it is not certain they got it', m.id);
    } catch (error) {
      if (error instanceof RetryLater) return sent;
      const why = (error as Error).message.replace(/^Text could not be sent: /, '');
      // The provider asks for a pause; they stay in the queue.
      if (why.includes('slow down')) return sent;
      const messageId = ctx.db
        .prepare('SELECT id FROM messages WHERE idempotency_key = ?')
        .pluck()
        .get(key) as string | undefined;
      done('failed', why.slice(0, 300), messageId ?? null);
      failures += 1;
      if (failures >= GIVE_UP_AFTER) {
        ctx.db
          .prepare("UPDATE text_campaigns SET status = 'paused', problem = ? WHERE id = ?")
          .run(why.slice(0, 300), id);
        return sent;
      }
    }
  }
  const left = ctx.db
    .prepare("SELECT 1 FROM text_campaign_people WHERE campaign_id = ? AND status = 'waiting'")
    .get(id);
  if (left === undefined) {
    ctx.db
      .prepare(
        "UPDATE text_campaigns SET status = 'done', finished_at = ? WHERE id = ? AND status = 'sending'",
      )
      .run(timestamp(ctx), id);
  }
  return sent;
}

/** Asks the provider what became of campaign texts, a few at a time, for three days. */
export async function checkTextDeliveries(ctx: Ctx, transport: SmsTransport): Promise<number> {
  if (transport.delivery === undefined) return 0;
  const now = ctx.now().getTime();
  const rows = ctx.db
    .prepare(
      `SELECT m.id, m.provider_message_id AS sid FROM messages m
       JOIN text_campaign_people p ON p.message_id = m.id
       WHERE m.status = 'sent' AND m.delivery IS NULL AND m.provider_message_id IS NOT NULL
         AND m.sent_at > ? AND (m.delivery_checked_at IS NULL OR m.delivery_checked_at < ?)
       ORDER BY m.delivery_checked_at IS NOT NULL, m.delivery_checked_at, m.id LIMIT 20`,
    )
    .all(new Date(now - 3 * DAY).toISOString(), new Date(now - 10 * 60_000).toISOString()) as {
    id: string;
    sid: string;
  }[];
  let known = 0;
  for (const { id, sid } of rows) {
    // Noted first: one that can't be asked about must not hold up the others next time.
    ctx.db
      .prepare('UPDATE messages SET delivery_checked_at = ? WHERE id = ?')
      .run(timestamp(ctx), id);
    const d = await transport.delivery(sid);
    if (d === null) continue;
    known += 1;
    ctx.db
      .prepare(
        'UPDATE messages SET delivery = ?, status_reason = coalesce(?, status_reason) WHERE id = ?',
      )
      .run(d.result, d.reason, id);
  }
  return known;
}

export interface TextCampaignResults {
  people: number;
  waiting: number;
  sent: number;
  delivered: number;
  undelivered: number;
  /** Wrote back, or asked to stop, in the week after they got it. */
  replied: number;
  stopped: number;
  skipped: { reason: string; people: number }[];
  failed: { reason: string; people: number }[];
}

export function textCampaignResults(ctx: Ctx, id: string): TextCampaignResults {
  const rows = ctx.db
    .prepare(
      `SELECT p.contact_id, p.status, p.reason, m.sent_at, m.delivery FROM text_campaign_people p
       LEFT JOIN messages m ON m.id = p.message_id WHERE p.campaign_id = ?`,
    )
    .all(id) as {
    contact_id: string;
    status: 'waiting' | 'sent' | 'skipped' | 'failed';
    reason: string | null;
    sent_at: string | null;
    delivery: string | null;
  }[];
  const after = (types: string, extra: string) =>
    ctx.db
      .prepare(
        `SELECT count(*) FROM text_campaign_people p JOIN messages m ON m.id = p.message_id
         WHERE p.campaign_id = ? AND p.status = 'sent' AND EXISTS (SELECT 1 FROM events e
           WHERE e.contact_id = p.contact_id AND e.type IN (${types}) ${extra}
             AND e.occurred_at >= m.sent_at
             AND julianday(e.occurred_at) <= julianday(m.sent_at) + ${String(RESULT_DAYS)})`,
      )
      .pluck()
      .get(id) as number;
  const reasons = (status: string) => {
    const counts = new Map<string, number>();
    for (const r of rows)
      if (r.status === status)
        counts.set(r.reason ?? 'unknown', (counts.get(r.reason ?? 'unknown') ?? 0) + 1);
    return tally(counts);
  };
  const count = (is: (r: (typeof rows)[number]) => boolean) => rows.filter(is).length;
  return {
    people: rows.length,
    waiting: count((r) => r.status === 'waiting'),
    sent: count((r) => r.status === 'sent'),
    delivered: count((r) => r.delivery === 'delivered'),
    undelivered: count((r) => r.delivery === 'undelivered'),
    // STOP is not a reply; an answer to the age question is.
    replied: after(
      "'sms.received', 'whatsapp.received'",
      "AND (json_extract(e.properties, '$.handled') IS NULL OR json_extract(e.properties, '$.age') = 1)",
    ),
    stopped: after(
      "'sms.unsubscribed'",
      "AND json_extract(e.properties, '$.source') LIKE 'replied %'",
    ),
    skipped: reasons('skipped'),
    failed: reasons('failed'),
  };
}
