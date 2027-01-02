import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { personName } from '../crm/personName.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { businessToday, formatDate } from '../revenue/documents.js';
import { wordsPdf, type Words } from '../revenue/wordsPdf.js';
import { getSettings } from '../settings/settings.js';
import { readSecret, saveSecret, secretMayReturn } from '../security/secretBox.js';
import { sha256 } from '../security/secrets.js';
import { writeZip } from '../util/zip.js';
import { hidePrivate } from './private.js';
import type { ChatModel } from './model.js';
import { CHECKER_PAGE } from './receiptChecker.js';
import {
  addReceipt,
  chained,
  namedIn,
  SELECT,
  START,
  type Receipt,
  type ReceiptBody,
} from './receiptLog.js';

/**
 * Receipts for what the AI did: every answer of the AI and every yes or no of a person, one
 * line each. A line holds the fingerprint of the one before it, so a line that is changed or
 * taken out breaks every line after it. Once a day the last line is signed with a key that
 * lives in the Mac's Keychain. An export can be checked without SAM (receiptChecker.ts).
 */
const KEY = 'ai_receipts_key';
const toSign = (seq: number, hash: string, at: string) =>
  ['SAM AI receipts', seq, hash, at].join('\n');

/** The same model, with a receipt for every answer. */
export function withReceipts(ctx: Ctx, model: ChatModel): ChatModel {
  return {
    name: model.name,
    chat: async (messages, options) => {
      const reply = await model.chat(messages, options);
      const given = messages.map((m) => m.content).join('\n');
      const tools = reply.toolCalls.map((t) => t.name);
      addReceipt(ctx, {
        kind: 'answer',
        model: model.name,
        given: sha256(given),
        about: namedIn(ctx, `${given}\n${reply.content}`),
        said: hidePrivate(
          ctx,
          [reply.content, tools.length === 0 ? '' : `(used: ${tools.join(', ')})`]
            .filter((t) => t !== '')
            .join(' ') || '(nothing)',
        ),
      });
      return reply;
    },
  };
}

// ---------------------------------------------------------------- Signing and checking

function signingKey(ctx: Ctx): string {
  const saved = readSecret(ctx, KEY);
  if (saved !== null) return saved;
  if (secretMayReturn(ctx, KEY)) {
    throw new SamError(
      'CONFLICT',
      "SAM can't use your Mac's Keychain now. Unlock it and try again.",
    );
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  saveSecret(ctx, KEY, pem);
  return pem;
}

interface Seal {
  seq: number;
  at: string;
  publicKey: string;
  signature: string;
}
const SEALS = 'SELECT seq, at, public_key AS publicKey, signature FROM ai_receipt_seals';

/** Signs the last line, unless it is signed already. `daily`: at most once a day. */
export function signReceipts(ctx: Ctx, options: { daily?: boolean } = {}): void {
  const last = ctx.db.prepare(`${SELECT} ORDER BY seq DESC LIMIT 1`).get() as Receipt | undefined;
  const seal = ctx.db.prepare(`${SEALS} ORDER BY seq DESC LIMIT 1`).get() as Seal | undefined;
  if (last === undefined || seal?.seq === last.seq) return;
  const at = timestamp(ctx);
  if (options.daily === true && seal?.at.slice(0, 10) === at.slice(0, 10)) return;
  const key = createPrivateKey(signingKey(ctx));
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' });
  ctx.db
    .prepare('INSERT INTO ai_receipt_seals (seq, at, public_key, signature) VALUES (?, ?, ?, ?)')
    .run(
      last.seq,
      at,
      publicKey.toString('base64'),
      sign(null, Buffer.from(toSign(last.seq, last.hash, at)), key).toString('base64'),
    );
}

export interface ReceiptState {
  lines: number;
  /** Null when every line and signature is right, else the first line that is not. */
  brokenAt: number | null;
  signedAt: string | null;
  /** The first letters of the key's fingerprint, to compare with an export. */
  key: string | null;
}

/** Works out every fingerprint and signature again. */
export function receiptState(ctx: Ctx): ReceiptState {
  const seals = new Map((ctx.db.prepare(SEALS).all() as Seal[]).map((s) => [s.seq, s]));
  let prev = START;
  let lines = 0;
  let brokenAt: number | null = null;
  let last: Seal | undefined;
  for (const r of ctx.db.prepare(`${SELECT} ORDER BY seq`).iterate() as Iterable<Receipt>) {
    lines++;
    const seal = seals.get(r.seq);
    const right =
      r.seq === lines &&
      (r.body === null || sha256(r.body) === r.bodyHash) &&
      chained(prev, r.seq, r.at, r.bodyHash) === r.hash &&
      (seal === undefined ||
        verify(
          null,
          Buffer.from(toSign(seal.seq, r.hash, seal.at)),
          createPublicKey({
            key: Buffer.from(seal.publicKey, 'base64'),
            type: 'spki',
            format: 'der',
          }),
          Buffer.from(seal.signature, 'base64'),
        ));
    if (!right) brokenAt ??= r.seq;
    if (seal !== undefined) last = seal;
    prev = r.hash;
  }
  return {
    lines,
    brokenAt,
    signedAt: last?.at ?? null,
    key: last === undefined ? null : sha256(Buffer.from(last.publicKey, 'base64')).slice(0, 16),
  };
}

// ---------------------------------------------------------------- Taking it out

const periodSchema = z
  .object({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    contactId: z.string().min(1).max(100).optional(),
  })
  .strict();
export type ReceiptPeriod = z.input<typeof periodSchema>;

interface Chosen {
  /** Every line of the period. */
  lines: Receipt[];
  /** Those that are shown, with their words. */
  shown: { seq: number; at: string; body: ReceiptBody }[];
  before: string;
}

function choose(ctx: Ctx, input: ReceiptPeriod): Chosen {
  const v = parseInput(periodSchema, input, 'period');
  const lines = ctx.db
    .prepare(`${SELECT} WHERE at >= ? AND substr(at, 1, 10) <= ? ORDER BY seq`)
    .all(v.from ?? '', v.to ?? '9999') as Receipt[];
  const shown = lines.flatMap((r) => {
    if (r.body === null) return [];
    const body = JSON.parse(r.body) as ReceiptBody;
    return v.contactId === undefined || body.about.some((a) => a.id === v.contactId)
      ? [{ seq: r.seq, at: r.at, body }]
      : [];
  });
  const first = lines[0]?.seq ?? 1;
  const before = ctx.db
    .prepare('SELECT hash FROM ai_receipts WHERE seq = ?')
    .pluck()
    .get(first - 1);
  return { lines, shown, before: typeof before === 'string' ? before : START };
}

export interface ReceiptLine {
  seq: number;
  at: string;
  kind: ReceiptBody['kind'];
  job: string;
  who: string | null;
  model: string | null;
  about: { id: string; name: string }[];
  said: string;
}

/** The newest lines, for the screen. */
export function listReceipts(ctx: Ctx, input: ReceiptPeriod = {}): ReceiptLine[] {
  return choose(ctx, input)
    .shown.slice(-200)
    .reverse()
    .map(({ seq, at, body }) => ({
      seq,
      at,
      kind: body.kind,
      job: body.job,
      who: body.who,
      model: body.model ?? null,
      about: body.about.map(({ id, name }) => ({ id, name })),
      said: body.said,
    }));
}

/** A line's words with the names of everybody but one customer taken out. */
function onlyAbout(body: ReceiptBody, contactId: string): { said: string; others: boolean } {
  let said = body.said;
  let others = false;
  for (const a of body.about) {
    if (a.id === contactId) continue;
    others = true;
    for (const n of [a.name, ...(a.type === 'contact' ? a.name.split(' ') : [])]) {
      if (n.length > 1) said = said.replaceAll(n, '[someone else]');
    }
  }
  return { said, others };
}

/**
 * The lines as a file anyone can check. For one customer, the lines about others are there
 * with only their fingerprint, so the chain can be checked and nobody else can be read.
 */
function sealedFile(ctx: Ctx, c: Chosen, contactId?: string): string {
  const open = new Set(
    c.shown
      .filter((s) => contactId === undefined || !onlyAbout(s.body, contactId).others)
      .map((s) => s.seq),
  );
  const seqs = new Set(c.lines.map((l) => l.seq));
  return JSON.stringify(
    {
      what: 'SAM AI receipts',
      version: 1,
      before: c.before,
      lines: c.lines.map((l) => ({ ...l, body: open.has(l.seq) ? l.body : null })),
      seals: (ctx.db.prepare(`${SEALS} ORDER BY seq`).all() as Seal[]).filter((s) =>
        seqs.has(s.seq),
      ),
    },
    null,
    1,
  );
}

/** Words for the jobs people ask about most; any other is said as it is called. */
const JOBS: Record<string, string> = {
  ask: 'a question to SAM',
  answers: 'a website chat',
  automations: 'an automation',
  moods: 'reading how a customer feels',
  details: 'looking for new details in an email',
  agents: 'an AI agent',
  applyChanges: 'saving what the AI prepared',
  decideChange: 'saying yes or no to the AI',
};
const jobWords = (job: string) =>
  JOBS[job] ?? job.replace(/([A-Z])/g, (l) => ` ${l.toLowerCase()}`).trim();

/** A report for a complaint: what the AI did and who agreed, in plain words, as a PDF. */
function reportPdf(ctx: Ctx, c: Chosen, v: ReceiptPeriod): Buffer {
  const settings = getSettings(ctx);
  const moment = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: settings?.timezone ?? 'UTC',
  });
  const person = v.contactId === undefined ? null : personName(getContact(ctx, v.contactId));
  const answers = c.shown.filter((s) => s.body.kind === 'answer').length;
  const parts: Words[] = [
    {
      text: `${settings === null ? '' : `${settings.businessName}. `}Made on ${formatDate(businessToday(ctx))}${person === null ? '' : `, about ${person}`}${v.from === undefined ? '' : `, from ${formatDate(v.from)}`}${v.to === undefined ? '' : ` to ${formatDate(v.to)}`}.`,
    },
    {
      text:
        c.shown.length === 0
          ? 'The AI did nothing in this period.'
          : `The AI answered ${String(answers)} ${answers === 1 ? 'time' : 'times'}, and a person or a rule of the business decided ${String(c.shown.length - answers)} ${c.shown.length - answers === 1 ? 'time' : 'times'}. Everything is listed below, oldest first.`,
    },
  ];
  for (const { seq, at, body } of c.shown) {
    const said = v.contactId === undefined ? body.said : onlyAbout(body, v.contactId).said;
    parts.push(
      { kind: 'heading', text: `${moment.format(new Date(at))} (line ${String(seq)})` },
      {
        text:
          body.kind === 'answer'
            ? `The AI (${body.model ?? 'not known'}) was used for ${jobWords(body.job)}${body.who === null ? '' : ` by ${body.who}`}. It wrote: “${said}”`
            : `${body.who ?? 'SAM, by a rule of the business,'} decided: ${said}`,
      },
    );
  }
  parts.push({
    kind: 'note',
    text: 'How to check this: the file “receipts.json” that came with this report holds the same lines, each sealed to the one before it and signed. Open “check.html” in a web browser and choose that file. It says whether a line was changed or taken out. Lines about other customers show only their fingerprint. The signature shows that the lines did not change after they were signed; it does not show that the AI was right.',
  });
  return wordsPdf('What the AI did', parts);
}

/** The report, the sealed file and the page that checks it, together in one zip. */
export function exportReceipts(ctx: Ctx, input: ReceiptPeriod = {}): Buffer {
  signReceipts(ctx);
  const chosen = choose(ctx, input);
  return writeZip({
    'report.pdf': reportPdf(ctx, chosen, input),
    'receipts.json': Buffer.from(sealedFile(ctx, chosen, input.contactId)),
    'check.html': Buffer.from(CHECKER_PAGE),
  });
}
