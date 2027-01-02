import { createHash } from 'node:crypto';
import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { dataQuality } from '../crm/dataQuality.js';
import { findDuplicateContacts } from '../crm/duplicates.js';
import { listCustomerHealth } from '../crm/customerHealth.js';
import { getContact } from '../crm/contacts.js';
import { personName } from '../crm/personName.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError } from '../errors.js';
import { addDays, businessToday, formatDate } from '../revenue/documents.js';
import { invoiceLabel, listInvoices } from '../revenue/invoices.js';
import { sealedFor } from '../security/sealed.js';
import { wallTime } from '../service/calendar.js';
import { listContracts } from '../service/contracts.js';
import { addPromise } from '../service/promises.js';
import { getSettings } from '../settings/settings.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { sentences } from '../util/sentences.js';
import { spokenDate } from '../util/spokenDate.js';
import { asData } from './assistant.js';
import { nextBestActions } from './helpers.js';
import type { ChatModel } from './model.js';
import { ownWords, TALKS, type Said } from './talks.js';
import { askJson, DATA_RULE, within } from './visitorTalk.js';

/**
 * Night work: while nobody works, SAM does the jobs the owner picked and the AI reads what was
 * said with every customer, new and changed first. It only ever notes what it found, with the
 * words it found it in; nothing is sent or changed without a yes. Where it stopped is in the
 * database, so it goes on after a restart.
 */
export const NIGHT_JOBS = {
  reading: 'Read what customers and the team wrote',
  duplicates: 'Find people who are in SAM twice, and wrong details',
  reminders: 'Get reminders for late invoices ready',
  quiet: 'Find customers who went quiet',
  contracts: 'Look for contracts that end soon',
  tomorrow: 'Prepare the calls and visits of the day',
} as const;
export type NightJob = keyof typeof NIGHT_JOBS;
const JOBS = Object.keys(NIGHT_JOBS) as NightJob[];

const schema = z
  .object({
    on: z.boolean(),
    /** Hours of the day where the business is. */
    from: z.int().min(0).max(23),
    to: z.int().min(0).max(23),
    jobs: z.array(z.enum(JOBS)).max(JOBS.length),
  })
  .strict();
export type NightSettings = z.output<typeof schema>;
const KEY = 'night';
const STATE = 'night_state';

export const nightSettings = (ctx: Ctx): NightSettings =>
  (readMeta(ctx, KEY) as NightSettings | null) ?? { on: false, from: 20, to: 7, jobs: JOBS };
export function saveNight(ctx: Ctx, input: unknown): NightSettings {
  const v = parseInput(schema, input, 'night work');
  writeMeta(ctx, KEY, v);
  return v;
}

interface State {
  /** The day the night began on. */
  night: string;
  done: NightJob[];
  /** Customers read, and things found, in this night. */
  read: number;
  found: number;
}
/** Why night work does not run now, or null when it may. */
export type Waits = 'off' | 'day' | 'people' | 'battery' | null;

export interface Around {
  /** False on battery. */
  power: boolean;
  /** Whether nobody used SAM or the computer lately. */
  quiet: boolean;
}

/** The night it is now, or null by day. */
function nightNow(ctx: Ctx, s: NightSettings): string | null {
  const now = wallTime(ctx.now(), getSettings(ctx)?.timezone ?? 'UTC');
  const { from, to } = s;
  const inside = from <= to ? now.h >= from && now.h < to : now.h >= from || now.h < to;
  if (!inside) return null;
  return from > to && now.h < to ? addDays(businessToday(ctx), -1) : businessToday(ctx);
}

export function nightWaits(ctx: Ctx, around: Around): Waits {
  const s = nightSettings(ctx);
  return !s.on
    ? 'off'
    : nightNow(ctx, s) === null
      ? 'day'
      : !around.power
        ? 'battery'
        : !around.quiet
          ? 'people'
          : null;
}

// ---------------------------------------------------------------- What was found

export interface NightFinding {
  id: string;
  kind: string;
  contactId: string | null;
  title: string;
  /** The words or facts it comes from. */
  proof: string;
  /** The page with the proof. */
  path: string;
  cents: number;
  currency: string | null;
  /** The record a button works on, e.g. an invoice. */
  recordId: string | null;
  foundAt: string;
}

type New = Omit<NightFinding, 'id' | 'foundAt' | 'cents' | 'currency' | 'recordId'> &
  Partial<Pick<NightFinding, 'cents' | 'currency' | 'recordId'>> & { key: string };

/** One thing is noted once: what somebody put away does not come back. */
function note(ctx: Ctx, f: New): boolean {
  return (
    ctx.db
      .prepare(
        `INSERT INTO night_findings (id, key, kind, contact_id, title, proof, path, cents, currency, record_id, found_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO NOTHING`,
      )
      .run(
        ctx.newId(),
        createHash('sha256').update(f.key).digest('hex'),
        f.kind,
        f.contactId,
        f.title,
        f.proof,
        f.path,
        f.cents ?? 0,
        f.currency ?? null,
        f.recordId ?? null,
        timestamp(ctx),
      ).changes > 0
  );
}

export const nightFindings = (ctx: Ctx, limit = 200): NightFinding[] =>
  ctx.db
    .prepare(
      `SELECT id, kind, contact_id AS contactId, title, proof, path, cents, currency,
         record_id AS recordId, found_at AS foundAt
       FROM night_findings WHERE put_away_at IS NULL
         AND (kind <> 'reminder' OR record_id IN (SELECT id FROM invoices WHERE status = 'open'))
         AND (kind <> 'prepare' OR found_at > ?) ORDER BY found_at DESC, id LIMIT ?`,
    )
    .all(new Date(ctx.now().getTime() - 86_400_000).toISOString(), limit) as NightFinding[];

/** Done or not useful: off the list for good. */
export function putAway(ctx: Ctx, id: string): void {
  const done = ctx.db
    .prepare('UPDATE night_findings SET put_away_at = ? WHERE id = ? AND put_away_at IS NULL')
    .run(timestamp(ctx), id);
  if (done.changes === 0) throw notFound('Finding', id);
}

// ---------------------------------------------------------------- Jobs without the AI

const QUIET_DAYS = 90;
const ENDS_DAYS = 60;

const WORK: Record<Exclude<NightJob, 'reading'>, (ctx: Ctx) => New[]> = {
  duplicates: (ctx) => {
    const wrong = dataQuality(ctx).find((q) => q.type === 'contact')?.issues.find((i) => i.id === 'wrong'); // prettier-ignore
    return [
      ...findDuplicateContacts(ctx)
        .slice(0, 20)
        .map((g) => ({
          key: `twice:${[...g.contactIds].sort().join()}`,
          kind: 'twice',
          contactId: g.contactIds[0] ?? null,
          title: `${personName(getContact(ctx, g.contactIds[0] ?? ''))} may be in SAM ${g.contactIds.length === 2 ? 'twice' : `${String(g.contactIds.length)} times`}`,
          proof: `They share the same ${g.reasons.join(' and ')}`,
          path: 'duplicates',
        })),
      ...(wrong === undefined || wrong.records === 0
        ? []
        : [
            {
              key: `wrong:${String(wrong.records)}`,
              kind: 'wrong',
              contactId: null,
              title: `${String(wrong.records)} ${wrong.records === 1 ? 'person has' : 'people have'} details that look wrong`,
              proof: 'For example an email address that can’t exist',
              path: 'quality',
            },
          ]),
    ];
  },
  reminders: (ctx) => {
    const lately = ctx.db.prepare(
      "SELECT 1 FROM events WHERE type = 'invoice.reminded' AND contact_id = ? AND occurred_at > ?",
    );
    const week = new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString();
    return listInvoices(ctx, { status: 'open', overdue: true })
      .filter((i) => i.contactId !== null && lately.get(i.contactId, week) === undefined)
      .map((i) => ({
        key: `reminder:${i.id}:${businessToday(ctx).slice(0, 7)}`,
        kind: 'reminder',
        contactId: i.contactId,
        title: `A reminder for ${invoiceLabel(i)} is ready`,
        proof: `It was due on ${formatDate(i.dueDate ?? '')}, and nobody reminded them this week`,
        path: `money/${i.id}`,
        cents: i.balanceCents,
        currency: i.currency,
        recordId: i.id,
      }));
  },
  quiet: (ctx) =>
    listCustomerHealth(ctx)
      .filter((h) => h.quietDays !== null && h.quietDays >= QUIET_DAYS)
      .slice(0, 10)
      .map((h) => ({
        key: `quiet:${h.id}:${businessToday(ctx).slice(0, 7)}`,
        kind: 'quiet',
        contactId: h.type === 'contact' ? h.id : null,
        title: `${h.name} went quiet`,
        proof: `Nothing from them for ${String(h.quietDays)} days`,
        path: `${h.type === 'contact' ? 'contacts' : 'companies'}/${h.id}`,
      })),
  contracts: (ctx) => {
    const today = businessToday(ctx);
    const last = addDays(today, ENDS_DAYS);
    const soon = (day: string | null): day is string => day !== null && day >= today && day <= last;
    const papers = ctx.db
      .prepare(
        `SELECT id, title, contact_id AS contactId, sections, ends_on AS endsOn, substr(created_at, 1, 10) AS day
         FROM written_contracts WHERE status = 'signed'`,
      )
      .all() as {
      id: string;
      title: string;
      contactId: string | null;
      sections: string;
      endsOn: string | null;
      day: string;
    }[];
    return [
      ...listContracts(ctx)
        .filter((c) => c.status === 'running' && soon(c.endsOn))
        .map((c) => ({
          key: `ends:${c.id}:${c.endsOn ?? ''}`,
          kind: 'contract',
          contactId: c.contactId,
          title: `The contract “${c.name}” ends on ${formatDate(c.endsOn ?? '')}`,
          proof: `With ${c.contactName ?? c.companyName ?? 'a customer'}`,
          path: 'contracts',
        })),
      ...papers.flatMap((p) => {
        const said =
          p.endsOn === null ? endInWords(JSON.parse(p.sections) as { body?: string }[], p.day) : null; // prettier-ignore
        const day = p.endsOn ?? said?.day ?? null;
        if (!soon(day)) return [];
        return [
          {
            key: `ends:${p.id}:${day}`,
            kind: 'contract',
            contactId: p.contactId,
            title: `The signed contract “${p.title}” ends on ${formatDate(day)}`,
            proof: said?.sentence ?? 'That is the end date written on it',
            path: `contracts-to-sign/${p.id}`,
          },
        ];
      }),
    ];
  },
  tomorrow: (ctx) => {
    // After midnight, "tomorrow" is the morning that comes.
    const hour = wallTime(ctx.now(), getSettings(ctx)?.timezone ?? 'UTC').h;
    const day = hour < 12 ? businessToday(ctx) : addDays(businessToday(ctx), 1);
    const visits = ctx.db
      .prepare(
        `SELECT 'visits/' || id AS path, title, contact_id AS contactId, coalesce(at_time, '') AS time
         FROM field_jobs WHERE day = ? AND status = 'planned'`,
      )
      .all(day) as Meeting[];
    const zone = getSettings(ctx)?.timezone ?? 'UTC';
    const booked = (
      ctx.db
        .prepare(
          `SELECT 'contacts/' || contact_id AS path, title, contact_id AS contactId, starts_at AS time
           FROM bookings WHERE status = 'confirmed' AND starts_at BETWEEN ? AND ? AND contact_id IS NOT NULL
             AND id NOT IN (SELECT booking_id FROM field_jobs WHERE booking_id IS NOT NULL)`,
        )
        .all(`${addDays(day, -1)}T00:00:00.000Z`, `${addDays(day, 1)}T23:59:59.999Z`) as Meeting[]
    ).flatMap((b) => {
      const t = wallTime(new Date(b.time), zone);
      const two = (n: number) => String(n).padStart(2, '0');
      const on = `${String(t.y)}-${two(t.m)}-${two(t.d)}`;
      return on === day ? [{ ...b, time: `${two(t.h)}:${two(t.mi)}` }] : [];
    });
    return [...visits, ...booked].map((m) => {
      const who = m.contactId === null ? null : personName(getContact(ctx, m.contactId));
      const last = m.contactId === null ? undefined : lastSaid(ctx, m.contactId);
      const todo = m.contactId === null ? [] : nextBestActions(ctx, m.contactId).slice(0, 3);
      return {
        key: `prepare:${m.path}:${day}`,
        kind: 'prepare',
        contactId: m.contactId,
        title: [m.time, m.title, who === null ? '' : `with ${who}`].filter((t) => t !== '').join(' '), // prettier-ignore
        proof:
          [
            ...todo.map((t) => `${t.action}. ${t.why}.`),
            ...(last === undefined ? [] : [`They last wrote: “${last.slice(0, 200)}”`]),
          ].join('\n') || 'Nothing open with them',
        path: m.path,
      };
    });
  },
};
interface Meeting {
  path: string;
  title: string;
  contactId: string | null;
  time: string;
}

/** An end date in the text of a contract, when nobody filled it in. */
function endInWords(
  sections: { body?: string }[],
  signed: string,
): { sentence: string; day: string } | null {
  for (const s of sections.flatMap((x) => sentences(x.body ?? ''))) {
    if (!/\b(?:ends?|until|expires?|runs? to|terminates? on|up to)\b/i.test(s)) continue;
    const day = spokenDate(s, signed);
    if (day !== null) return { sentence: s.slice(0, 300), day };
  }
  return null;
}

// ---------------------------------------------------------------- Reading with the AI

const KINDS = {
  unhappy: 'sounds unhappy',
  question: 'asked something nobody answered',
  buy: 'may want to buy',
  date: 'named a date to remember',
} as const;
const MOST_TEXT = 9000;
const LIMIT_MS = 120_000;
const flat = (t: string) =>
  t
    .toLowerCase()
    .replace(/[“”‘’"']/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function saidSince(ctx: Ctx, contactId: string, since: string): Said[] {
  const notes = `SELECT id, 'contacts/' || contact_id AS record, contact_id AS contactId, body AS text, created_at AS at, 0 AS files, 'us' AS "from" FROM notes`;
  return [...TALKS, notes]
    .flatMap(
      (sql) =>
        ctx.db
          .prepare(
            `SELECT * FROM (${sql}) WHERE contactId = ? AND at > ? ORDER BY at DESC, id DESC LIMIT 30`,
          )
          .all(contactId, since) as Said[],
    )
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}
const lastSaid = (ctx: Ctx, contactId: string) =>
  saidSince(ctx, contactId, '').findLast((m) => m.from === 'customer' && m.text.trim() !== '')
    ?.text;

/** Fills the list for this night: changed since they were read first, then never read. */
function fillQueue(ctx: Ctx): void {
  ctx.db
    .prepare(
      `INSERT INTO night_reads (contact_id, waiting)
       SELECT c.id, CASE WHEN r.read_at IS NOT NULL OR c.updated_at > @week THEN 1 ELSE 2 END
       FROM contacts c LEFT JOIN night_reads r ON r.contact_id = c.id
       WHERE c.archived_at IS NULL AND (r.read_at IS NULL OR c.updated_at > r.read_at
         OR EXISTS (SELECT 1 FROM events e WHERE e.contact_id = c.id AND e.occurred_at > r.read_at))
       ON CONFLICT (contact_id) DO UPDATE SET waiting = excluded.waiting`,
    )
    .run({ week: new Date(ctx.now().getTime() - 7 * 86_400_000).toISOString() });
}

/** Reads the next customer. Null when everybody was read. */
async function readNext(ctx: Ctx, model: ChatModel): Promise<number | null> {
  const next = ctx.db
    .prepare(
      `SELECT r.contact_id AS id, r.read_at AS readAt FROM night_reads r JOIN contacts c ON c.id = r.contact_id
       WHERE r.waiting > 0 ORDER BY r.waiting, c.updated_at DESC, c.id LIMIT 1`,
    )
    .get() as { id: string; readAt: string | null } | undefined;
  if (next === undefined) return null;
  const at = timestamp(ctx);
  const done = () =>
    ctx.db
      .prepare('UPDATE night_reads SET waiting = 0, read_at = ? WHERE contact_id = ?')
      .run(at, next.id);
  const year = new Date(ctx.now().getTime() - 365 * 86_400_000).toISOString();
  const said = sealedFor(ctx, 'ai', { contactId: next.id })
    ? []
    : saidSince(ctx, next.id, next.readAt ?? year);
  // The newest words matter most when there are too many.
  let room = MOST_TEXT;
  const given = said
    .reverse()
    .map((m) => ({ ...m, text: ownWords(m.text).slice(0, 1500) }))
    .filter((m) => m.text !== '' && (room -= m.text.length) > 0)
    .reverse();
  if (!given.some((m) => m.from === 'customer' || m.record.startsWith('contacts/'))) {
    done();
    return 0;
  }
  const r = await within(LIMIT_MS, (signal) =>
    askJson(
      model,
      [
        {
          role: 'system',
          content:
            `You read what one customer and a small business wrote to each other, in any language, and note what the owner should know. ${DATA_RULE} ` +
            'Note only what is clearly there; most of the time that is nothing. Copy the one sentence it is in exactly, letter for letter. Kinds: ' +
            '"unhappy": the customer is unhappy and it is not solved. "question": the customer asked something and no later message from us answers it. ' +
            '"buy": the customer asks about buying or hiring something more. "date": a date the business must not miss, such as an end date or an event. ' +
            '"we_promised": we said we would do something. "they_promised": the customer said they would do or pay something.',
        },
        {
          role: 'user',
          content: asData(
            given.map((m, i) => ({
              number: i + 1,
              day: m.at.slice(0, 10),
              from: m.from === 'customer' ? 'customer' : 'us',
              text: m.text,
            })),
          ),
        },
      ],
      {
        notes: {
          type: 'array',
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              kind: { enum: [...Object.keys(KINDS), 'we_promised', 'they_promised'] },
              message: { type: 'integer' },
              sentence: { type: 'string' },
            },
            required: ['kind', 'message', 'sentence'],
          },
        },
      },
      signal,
    ),
  );
  const name = personName(getContact(ctx, next.id));
  let found = 0;
  ctx.db.transaction(() => {
    for (const n of (Array.isArray(r.notes) ? r.notes : []) as Record<string, unknown>[]) {
      const m = given[Number(n.message) - 1];
      const sentence = typeof n.sentence === 'string' ? n.sentence.trim().slice(0, 400) : '';
      // Only words that are really there count; the rest the model made up.
      if (m === undefined || flat(sentence).length < 8 || !flat(m.text).includes(flat(sentence))) {
        continue;
      }
      if (n.kind === 'we_promised' || n.kind === 'they_promised') {
        const by = n.kind === 'we_promised' ? 'us' : 'them';
        if ((m.from === 'customer') !== (by === 'them') || m.from === 'ai') continue;
        const dueOn = spokenDate(sentence, m.at.slice(0, 10));
        // What the AI found always waits for a yes, money too.
        if (addPromise(ctx, m, by, { sentence, what: 'other', dueOn })) found++;
      } else if (typeof n.kind === 'string' && n.kind in KINDS) {
        if (n.kind !== 'date' && m.from !== 'customer') continue;
        const f = {
          key: `read:${next.id}:${n.kind}:${flat(sentence)}`,
          kind: n.kind,
          contactId: next.id,
          title: `${name} ${KINDS[n.kind as keyof typeof KINDS]}`,
          proof: `“${sentence}”`,
          path: m.record,
        };
        if (note(ctx, f)) found++;
      }
    }
    done();
  })();
  return found;
}

// ---------------------------------------------------------------- One step

/** Does the next bit of night work. True when there may be more. */
export async function nightStep(
  ctx: Ctx,
  model: ChatModel | null,
  around: Around,
): Promise<boolean> {
  if (nightWaits(ctx, around) !== null) return false;
  const s = nightSettings(ctx);
  const night = nightNow(ctx, s) ?? '';
  let state = readMeta(ctx, STATE) as State | null;
  if (state?.night !== night) state = { night, done: [], read: 0, found: 0 };
  const save = () => {
    writeMeta(ctx, STATE, state);
  };
  const job = s.jobs.find((j) => j !== 'reading' && !state.done.includes(j));
  if (job !== undefined && job !== 'reading') {
    ctx.db.transaction(() => {
      for (const f of WORK[job](ctx)) if (note(ctx, f)) state.found++;
      state.done.push(job);
      save();
    })();
    return true;
  }
  if (!s.jobs.includes('reading') || model === null) return false;
  if (!state.done.includes('reading')) {
    fillQueue(ctx);
    state.done.push('reading');
    save();
  }
  // Customers nothing was said with take no time, so go on to one the AI has to read.
  for (let i = 0; i < 200; i++) {
    let found: number | null;
    try {
      found = await readNext(ctx, model);
    } catch (error) {
      if (!isSamError(error)) throw error;
      return false; // Somebody needs the AI, or it is not running: the same customer comes again.
    }
    if (found === null) return false;
    state.read++;
    state.found += found;
    save();
    if (found > 0) break;
  }
  return true;
}

export interface NightView {
  settings: NightSettings;
  jobs: { key: NightJob; label: string }[];
  waits: Waits;
  last: { night: string; read: number; found: number } | null;
  /** Customers still to read. */
  toRead: number;
  findings: NightFinding[];
}
export function nightView(ctx: Ctx, around: Around): NightView {
  const last = readMeta(ctx, STATE) as State | null;
  return {
    settings: nightSettings(ctx),
    jobs: JOBS.map((key) => ({ key, label: NIGHT_JOBS[key] })),
    waits: nightWaits(ctx, around),
    last: last === null ? null : { night: last.night, read: last.read, found: last.found },
    toRead: ctx.db
      .prepare('SELECT count(*) FROM night_reads WHERE waiting > 0')
      .pluck()
      .get() as number,
    findings: nightFindings(ctx),
  };
}
