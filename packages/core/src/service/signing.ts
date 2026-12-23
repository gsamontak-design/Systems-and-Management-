import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, relayPublicBaseUrl, type RelayConnection } from '../relay/relay.js';
import { hasChoices } from '../revenue/choices.js';
import {
  BOTTOM,
  LEFT,
  pageNumbers,
  quotePdf,
  RIGHT,
  type DocumentFile,
} from '../revenue/documentPdf.js';
import { addDays, businessToday, needSettings, sendDocumentEmail } from '../revenue/documents.js';
import { drawPdf, PdfWriter, printable, wrapText } from '../revenue/pdf.js';
import { decideQuote, quoteLabel, sendableQuote, sendQuote } from '../revenue/quotes.js';
import { readSecret, saveSecret, secretMayReturn } from '../security/secretBox.js';
import { hmacSha256, randomToken, safeEqual, sha256 } from '../security/secrets.js';
import { audit } from '../team/audit.js';
import { sealForLink } from './portal.js';
import { contractLabel, getWrittenContract, writtenContractPdf } from './writtenContracts.js';

/**
 * Signing online. The exact PDF is kept and never changes; the customer reads it on the relay
 * from a copy only their link opens, asks for a one-time code (this app emails it), types or
 * draws their name and agrees. What comes back is checked again here, then written on a
 * certificate and sealed with this workspace's own key, so a later change can be noticed.
 *
 * This is a simple electronic signature with an email check. It is not a qualified one.
 */
export type SignatureOwner = { quoteId: string } | { writtenContractId: string };
export type SignatureStatus = 'waiting' | 'expired' | 'signed' | 'declined' | 'cancelled';

/** What was recorded when someone signed. */
export interface SignatureEvidence {
  name: string;
  email: string;
  method: 'typed' | 'drawn';
  /** Strokes on a 600 by 200 sheet, "x,y x,y;x,y ...", or null when typed. */
  drawn: string | null;
  signedAt: string;
  timeZone: string;
  ip: string | null;
  browser: string | null;
  codeSentAt: string;
  agreed: string;
  sha256: string;
}

export interface SignatureRequest {
  id: string;
  quoteId: string | null;
  writtenContractId: string | null;
  contactId: string;
  email: string;
  label: string;
  documentName: string;
  sha256: string;
  status: SignatureStatus;
  expiresAt: string;
  byName: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** When the last one-time code was emailed. */
  codeSentAt: string | null;
  evidence: SignatureEvidence | null;
}

interface Row {
  id: string;
  quote_id: string | null;
  written_contract_id: string | null;
  contact_id: string;
  email: string;
  label: string;
  document: Buffer;
  document_name: string;
  sha256: string;
  token: string;
  token_hash: string;
  status: Exclude<SignatureStatus, 'expired'>;
  expires_at: string;
  code_asked_at: string | null;
  code_hash: string | null;
  code_sent_at: string | null;
  codes_sent: number;
  published: string | null;
  by_name: string | null;
  created_at: string;
  finished_at: string | null;
  evidence: string | null;
  certificate: Buffer | null;
  seal: string | null;
  copy_sent_at: string | null;
}

/** Must match SIGN_INFO and the page in packages/relay/src/signing.ts. */
export const SIGN_INFO = 'sam-sign-v1';
export const SIGN_AGREEMENT =
  'I have read this document, I agree to it, and I agree to sign it electronically.';
export const CODE_MINUTES = 30;
/** Enough for a lost email, too few to fill someone's mailbox. */
const MAX_CODES = 10;
/** Its page, encrypted, must fit in one value on the relay. */
const MAX_DOCUMENT = 900 * 1024;

const fromRow = (ctx: Ctx, r: Row): SignatureRequest => ({
  id: r.id,
  quoteId: r.quote_id,
  writtenContractId: r.written_contract_id,
  contactId: r.contact_id,
  email: r.email,
  label: r.label,
  documentName: r.document_name,
  sha256: r.sha256,
  status: r.status === 'waiting' && r.expires_at <= timestamp(ctx) ? 'expired' : r.status,
  expiresAt: r.expires_at,
  byName: r.by_name,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
  codeSentAt: r.code_sent_at,
  evidence: r.evidence === null ? null : (JSON.parse(r.evidence) as SignatureEvidence),
});

const rowOf = (ctx: Ctx, id: string): Row => {
  const row = ctx.db.prepare('SELECT * FROM signature_requests WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Signature', id);
  return row;
};

const where = (of: SignatureOwner): [string, string] =>
  'quoteId' in of ? ['quote_id', of.quoteId] : ['written_contract_id', of.writtenContractId];

/** Every time something was sent to sign, newest first. */
export function listSignatures(ctx: Ctx, of: SignatureOwner): SignatureRequest[] {
  const [column, id] = where(of);
  return (
    ctx.db
      .prepare(
        `SELECT * FROM signature_requests WHERE ${column} = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(id) as Row[]
  ).map((r) => fromRow(ctx, r));
}

/** The exact file that was sent to sign, or the certificate of the signature. */
export function signatureFile(
  ctx: Ctx,
  id: string,
  what: 'document' | 'certificate',
): DocumentFile {
  const r = rowOf(ctx, id);
  if (what === 'document') return { name: r.document_name, bytes: r.document };
  if (r.certificate === null) throw new SamError('CONFLICT', 'It is not signed yet');
  return { name: `${r.document_name.replace(/\.pdf$/, '')} certificate.pdf`, bytes: r.certificate };
}

// ---------------------------------------------------------------- Sending

const TOO_OLD =
  'Your website relay is too old for signing online. Update the relay, or let the customer accept in the usual way.';

function relayOf(ctx: Ctx): RelayConnection {
  const conn = getRelayConnection(ctx);
  if (conn === null) {
    throw new SamError(
      'CONFLICT',
      'Connect the website relay first (Settings > Connections): the customer signs on its page.',
    );
  }
  return conn;
}

async function put(
  conn: RelayConnection,
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}${path}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 404) throw new SamError('CONFLICT', TOO_OLD);
  if (!res.ok) {
    throw new SamError('CONFLICT', `The relay did not take the document: ${String(res.status)}`);
  }
  return res.json();
}

/** What the relay's page must show changes with its status and its code. */
const stateOf = (r: Row) => `${r.status}:${r.code_hash ?? ''}`;

async function pushPage(ctx: Ctx, conn: RelayConnection, r: Row, fetchImpl: typeof fetch) {
  const waiting = r.status === 'waiting';
  await put(
    conn,
    `/signing/${r.token_hash}`,
    {
      expiresAt: r.expires_at,
      ...sealForLink(r.token, SIGN_INFO, {
        label: r.label,
        status: r.status,
        email: maskEmail(r.email),
        agreement: SIGN_AGREEMENT,
        sha256: r.sha256,
        fileName: r.document_name,
        document: waiting ? r.document.toString('base64') : null,
        code:
          !waiting || r.code_hash === null || r.code_sent_at === null
            ? null
            : { hash: r.code_hash, sentAt: r.code_sent_at, until: codeUntil(r.code_sent_at) },
      }),
    },
    fetchImpl,
  );
  ctx.db.prepare('UPDATE signature_requests SET published = ? WHERE id = ?').run(stateOf(r), r.id);
}

const codeUntil = (sentAt: string) =>
  new Date(Date.parse(sentAt) + CODE_MINUTES * 60_000).toISOString();

/** "a***@bloom.example": enough to know which mailbox to look in. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** Brings the relay's pages up to date: new codes, signed ones, and expired ones gone. */
export async function publishSignatures(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ pages: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const rows = ctx.db
    .prepare('SELECT * FROM signature_requests ORDER BY created_at DESC LIMIT 2000')
    .all() as Row[];
  // A business that never asked for a signature doesn't need its relay updated for this.
  if (rows.length === 0) return { pages: 0 };
  const shown = rows.filter((r) => r.expires_at > timestamp(ctx));
  const { missing } = parseInput(
    z.object({ missing: z.array(z.string()) }),
    await put(conn, '/signing', { keep: shown.map((r) => r.token_hash) }, fetchImpl),
    'relay answer',
  );
  for (const r of shown) {
    if (r.published !== stateOf(r) || missing.includes(r.token_hash)) {
      await pushPage(ctx, conn, r, fetchImpl);
    }
  }
  return { pages: shown.length };
}

/** Sends a quote or a written contract to its customer to sign, as the exact PDF it is now. */
export async function requestSignature(
  ctx: Ctx,
  transport: EmailTransport,
  of: SignatureOwner,
  fetchImpl: typeof fetch = fetch,
): Promise<SignatureRequest> {
  const conn = relayOf(ctx);
  needSettings(ctx);
  let file: DocumentFile;
  let contactId: string | null;
  let label: string;
  let lastDay = addDays(businessToday(ctx), 30);
  if ('quoteId' in of) {
    const q = sendableQuote(ctx, of.quoteId);
    if (hasChoices(q.lines)) {
      throw new SamError(
        'CONFLICT',
        'This quote still has choices for the customer, so there is no one document to sign. Send it in the usual way, or fix the choices first.',
      );
    }
    contactId = q.contactId;
    label = `Quote ${quoteLabel(q)}: ${q.title}`;
    lastDay = q.validUntil ?? lastDay;
    file = quotePdf(ctx, q.id, true);
  } else {
    const w = getWrittenContract(ctx, of.writtenContractId);
    if (w.status === 'signed') throw new SamError('CONFLICT', 'This contract is already signed');
    if (w.sections.length === 0) throw new SamError('VALIDATION', 'The contract has no text yet');
    if (w.missing.length > 0) {
      throw new SamError('VALIDATION', `Still to fill in: ${w.missing.join(', ')}`);
    }
    contactId = w.contactId;
    label = `Contract ${contractLabel(w)}: ${w.filled.title}`;
    file = writtenContractPdf(ctx, w.id, true);
  }
  const contact = contactId === null ? null : getContact(ctx, contactId);
  if (contact?.email == null) {
    throw new SamError('VALIDATION', 'Choose a customer with an email address: they sign it');
  }
  if (file.bytes.length > MAX_DOCUMENT) {
    throw new SamError('VALIDATION', 'The document is too big to sign online (900 KB at most)');
  }
  const [column, owner] = where(of);
  const id = ctx.newId();
  const token = randomToken();
  ctx.db
    .prepare(
      `INSERT INTO signature_requests (id, ${column}, contact_id, email, label, document, document_name,
         sha256, token, token_hash, status, expires_at, by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`,
    )
    .run(
      id,
      owner,
      contact.id,
      contact.email,
      label,
      file.bytes,
      file.name,
      sha256(file.bytes),
      token,
      sha256(token),
      `${addDays(lastDay, 2)}T00:00:00.000Z`,
      ctx.actor?.name ?? null,
      timestamp(ctx),
    );
  const url = `${relayPublicBaseUrl(conn)}/sign/${token}`;
  try {
    await pushPage(ctx, conn, rowOf(ctx, id), fetchImpl);
    if ('quoteId' in of) await sendQuote(ctx, transport, of.quoteId, url);
    else {
      const settings = needSettings(ctx);
      await sendDocumentEmail(ctx, transport, {
        contactId: contact.id,
        subject: `Please sign: ${label}`,
        intro: [
          `Hi ${contact.firstName ?? 'there'},`,
          `${settings.businessName} sent you a contract to read and sign online.`,
        ],
        table: { text: '', html: '' },
        outro: [
          { label: 'Read and sign the contract', url },
          'The link is only for you. If something is not right, just reply to this email.',
        ],
      });
    }
  } catch (error) {
    // Nothing reached the customer, so there is nothing to sign.
    ctx.db.prepare('DELETE FROM signature_requests WHERE id = ?').run(id);
    throw error;
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE signature_requests SET status = 'cancelled', finished_at = ?
         WHERE ${column} = ? AND id <> ? AND status = 'waiting'`,
      )
      .run(timestamp(ctx), owner, id);
    if (!('quoteId' in of)) {
      ctx.db.prepare("UPDATE written_contracts SET status = 'sent' WHERE id = ?").run(owner);
    }
    tell(ctx, rowOf(ctx, id), 'signature.requested');
  })();
  return fromRow(ctx, rowOf(ctx, id));
}

/** Stops a document that is still waiting; its link then says so. */
export function cancelSignature(ctx: Ctx, id: string): SignatureRequest {
  const r = rowOf(ctx, id);
  if (r.status !== 'waiting') throw new SamError('CONFLICT', 'It is not waiting any more');
  ctx.db.transaction(() => {
    finish(ctx, r, 'cancelled', timestamp(ctx));
    if (r.written_contract_id !== null) {
      ctx.db
        .prepare("UPDATE written_contracts SET status = 'draft' WHERE id = ?")
        .run(r.written_contract_id);
    }
  })();
  return fromRow(ctx, rowOf(ctx, id));
}

const finish = (ctx: Ctx, r: Row, status: 'cancelled' | 'declined', at: string) =>
  ctx.db
    .prepare('UPDATE signature_requests SET status = ?, finished_at = ? WHERE id = ?')
    .run(status, at, r.id);

function tell(ctx: Ctx, r: Row, type: string, at?: string, more: Record<string, unknown> = {}) {
  const w = r.written_contract_id === null ? null : getWrittenContract(ctx, r.written_contract_id);
  recordEvent(ctx, {
    type,
    contactId: r.contact_id,
    ...(w?.dealId == null ? {} : { dealId: w.dealId }),
    source: 'system',
    ...(at === undefined ? {} : { occurredAt: at }),
    properties: { signatureId: r.id, label: r.label, ...more },
  });
}

// ---------------------------------------------------------------- What the customer does

const DRAWN = /^\d{1,3},\d{1,3}(?: \d{1,3},\d{1,3})*(?:;\d{1,3},\d{1,3}(?: \d{1,3},\d{1,3})*)*$/;
const answerSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('code'), token: z.string() }).strict(),
  z
    .object({
      action: z.literal('decline'),
      token: z.string(),
      note: z.string().trim().max(2000).nullable(),
    })
    .strict(),
  z
    .object({
      action: z.literal('sign'),
      token: z.string(),
      name: z.string().trim().min(1).max(200),
      drawn: z.string().max(20_000).regex(DRAWN).nullable(),
      code: z.string().regex(/^\d{6}$/),
      agreed: z.literal(true),
      sha256: z.string(),
      ip: z.string().max(60).nullable(),
      browser: z.string().max(500).nullable(),
    })
    .strict(),
]);

const codeHash = (token: string, code: string) => hmacSha256(token, code);

/** What a customer did on the signing page (from the relay). Safe to repeat. */
export function receiveSignature(ctx: Ctx, raw: unknown, at: Date): void {
  const v = parseInput(answerSchema, raw, 'signature');
  const r = ctx.db
    .prepare('SELECT * FROM signature_requests WHERE token_hash = ?')
    .get(sha256(v.token)) as Row | undefined;
  if (r === undefined) throw new SamError('UNAUTHORIZED', 'This signing link is not genuine');
  const when = at.toISOString();
  if (r.status === 'signed' && v.action === 'sign') return;
  try {
    if (r.status !== 'waiting') throw new SamError('CONFLICT', `it is already ${r.status}`);
    if (r.expires_at <= when) throw new SamError('CONFLICT', 'the link had expired');
    if (v.action === 'code') {
      ctx.db
        .prepare('UPDATE signature_requests SET code_asked_at = ? WHERE id = ?')
        .run(when, r.id);
      return;
    }
    ctx.db.transaction(() => {
      if (v.action === 'decline') decline(ctx, r, v.note, at);
      else sign(ctx, r, v, at);
    })();
  } catch (error) {
    // The customer thinks they signed, so someone must know that it did not count, and the
    // relay's page must open again.
    if (isSamError(error) && v.action === 'sign') {
      ctx.db.prepare('UPDATE signature_requests SET published = NULL WHERE id = ?').run(r.id);
      tell(ctx, r, 'signature.refused', undefined, { reason: error.message });
    }
    throw error;
  }
}

function decline(ctx: Ctx, r: Row, note: string | null, at: Date): void {
  finish(ctx, r, 'declined', at.toISOString());
  const c = getContact(ctx, r.contact_id);
  const by = [c.firstName, c.lastName].filter((x) => x !== null).join(' ') || r.email;
  if (r.quote_id !== null) {
    decideQuote(ctx, r.quote_id, { decision: 'declined', by, note, at });
  } else {
    ctx.db
      .prepare("UPDATE written_contracts SET status = 'declined' WHERE id = ?")
      .run(r.written_contract_id);
  }
  tell(ctx, r, 'signature.declined', at.toISOString(), note === null ? {} : { note });
}

function sign(
  ctx: Ctx,
  r: Row,
  v: Extract<z.output<typeof answerSchema>, { action: 'sign' }>,
  at: Date,
): void {
  const signedAt = at.toISOString();
  if (
    r.code_hash === null ||
    r.code_sent_at === null ||
    !safeEqual(r.code_hash, codeHash(r.token, v.code)) ||
    codeUntil(r.code_sent_at) < signedAt
  ) {
    throw new SamError('UNAUTHORIZED', 'the one-time code was wrong or too old');
  }
  if (v.sha256 !== r.sha256 || sha256(r.document) !== r.sha256) {
    throw new SamError('CONFLICT', 'the document they saw is not the one that was sent');
  }
  const evidence: SignatureEvidence = {
    name: v.name,
    email: r.email,
    method: v.drawn === null ? 'typed' : 'drawn',
    drawn: v.drawn,
    signedAt,
    timeZone: needSettings(ctx).timezone ?? 'UTC',
    ip: v.ip,
    browser: v.browser,
    codeSentAt: r.code_sent_at,
    agreed: SIGN_AGREEMENT,
    sha256: r.sha256,
  };
  if (r.quote_id !== null) {
    decideQuote(ctx, r.quote_id, { decision: 'accepted', by: v.name, at });
  } else {
    ctx.db
      .prepare("UPDATE written_contracts SET status = 'signed' WHERE id = ?")
      .run(r.written_contract_id);
  }
  const text = JSON.stringify(evidence);
  const certificate = certificatePdf(ctx, r, evidence);
  ctx.db
    .prepare(
      `UPDATE signature_requests SET status = 'signed', finished_at = ?, evidence = ?, certificate = ?,
         seal = ?, code_hash = NULL WHERE id = ?`,
    )
    .run(signedAt, text, certificate, seal(signingKey(ctx), r, text, certificate), r.id);
  tell(ctx, r, 'signature.signed', signedAt, { by: v.name });
  audit(ctx, {
    action: 'signature.signed',
    objectType: 'signature',
    objectId: r.id,
    summary: `${v.name} signed ${r.label}`,
    details: { sha256: r.sha256 },
  });
}

/**
 * Emails the codes customers asked for (the page is told first, so the code works when it
 * arrives), and a copy of what they signed. Run it after collecting from the relay.
 */
export async function sendSignatureMail(
  ctx: Ctx,
  transport: EmailTransport,
  fetchImpl: typeof fetch = fetch,
): Promise<{ codes: number; copies: number }> {
  const asked = ctx.db
    .prepare(
      `SELECT * FROM signature_requests WHERE status = 'waiting' AND code_asked_at IS NOT NULL
         AND expires_at > ?`,
    )
    .all(timestamp(ctx)) as Row[];
  const done = { codes: 0, copies: 0 };
  for (const r of asked) {
    // Asked once is sent once, even if sending fails: they can ask again.
    ctx.db.prepare('UPDATE signature_requests SET code_asked_at = NULL WHERE id = ?').run(r.id);
    if (r.codes_sent >= MAX_CODES) continue;
    // The certificate names the address it was sent to, so the code may go nowhere else.
    if (getContact(ctx, r.contact_id).email !== r.email) {
      tell(ctx, r, 'signature.refused', undefined, {
        reason: `no code was sent, because their email address is no longer ${r.email}. Send it to sign again`,
      });
      continue;
    }
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    ctx.db
      .prepare(
        `UPDATE signature_requests SET code_hash = ?, code_sent_at = ?, codes_sent = codes_sent + 1
         WHERE id = ?`,
      )
      .run(codeHash(r.token, code), timestamp(ctx), r.id);
    await pushPage(ctx, relayOf(ctx), rowOf(ctx, r.id), fetchImpl);
    await sendDocumentEmail(ctx, transport, {
      contactId: r.contact_id,
      subject: `Your code to sign ${r.label}`,
      intro: [`Your one-time code is ${code}`],
      table: { text: '', html: '' },
      outro: [
        `Type it on the page where you are signing. It works for ${String(CODE_MINUTES)} minutes.`,
        'If you did not ask for this code, do nothing and do not pass it on.',
      ],
    });
    done.codes += 1;
  }
  const signed = ctx.db
    .prepare("SELECT * FROM signature_requests WHERE status = 'signed' AND copy_sent_at IS NULL")
    .all() as Row[];
  for (const r of signed) {
    ctx.db
      .prepare('UPDATE signature_requests SET copy_sent_at = ? WHERE id = ?')
      .run(timestamp(ctx), r.id);
    await sendDocumentEmail(ctx, transport, {
      contactId: r.contact_id,
      subject: `Signed: ${r.label}`,
      intro: ['Thank you for signing. Here is your copy, with the certificate of your signature.'],
      table: { text: '', html: '' },
      outro: ['Please keep both files.'],
      attachments: (['document', 'certificate'] as const).map((what) => {
        const f = signatureFile(ctx, r.id, what);
        return { filename: f.name, content: f.bytes };
      }),
    });
    done.copies += 1;
  }
  return done;
}

// ---------------------------------------------------------------- Certificate and checking

const KEY = 'signing_key';

function signingKey(ctx: Ctx): string {
  const saved = readSecret(ctx, KEY);
  if (saved !== null) return saved;
  // A new key could not check what the old one sealed.
  if (secretMayReturn(ctx, KEY)) {
    throw new SamError(
      'CONFLICT',
      "SAM can't use your Mac's Keychain now. Unlock it and try again.",
    );
  }
  const made = randomToken();
  saveSecret(ctx, KEY, made);
  return made;
}

const keyId = (key: string) => sha256(key).slice(0, 12);
const seal = (key: string, r: Row, evidence: string, certificate: Buffer) =>
  `${keyId(key)}:${hmacSha256(key, [r.id, r.label, r.email, r.sha256, evidence, sha256(certificate)].join('\n'))}`;

export interface SignatureCheck {
  /** ok: nothing changed. changed: something did. unknown: sealed on another Mac. */
  result: 'ok' | 'changed' | 'unknown';
  /** Whether the document still has the fingerprint it was signed with. */
  documentOk: boolean;
}

/** Works the fingerprint and the seal of a signed document out again and compares them. */
export function checkSignature(ctx: Ctx, id: string): SignatureCheck {
  const r = rowOf(ctx, id);
  if (r.seal === null || r.evidence === null || r.certificate === null) {
    throw new SamError('CONFLICT', 'It is not signed yet');
  }
  const { sha256: signed } = JSON.parse(r.evidence) as SignatureEvidence;
  const documentOk = sha256(r.document) === r.sha256 && signed === r.sha256;
  const key = readSecret(ctx, KEY);
  if (!documentOk) return { result: 'changed', documentOk };
  if (key === null || !r.seal.startsWith(`${keyId(key)}:`))
    return { result: 'unknown', documentOk };
  return {
    result: safeEqual(r.seal, seal(key, r, r.evidence, r.certificate)) ? 'ok' : 'changed',
    documentOk,
  };
}

/** The signature a file belongs to, by the file's fingerprint; null when SAM knows no such file. */
export function findSigned(ctx: Ctx, fingerprint: string): SignatureRequest | null {
  const wanted = parseInput(z.string().regex(/^[0-9a-f]{64}$/), fingerprint, 'fingerprint');
  const row = ctx.db
    .prepare("SELECT * FROM signature_requests WHERE sha256 = ? AND status = 'signed'")
    .get(wanted) as Row | undefined;
  return row === undefined ? null : fromRow(ctx, row);
}

const moment = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'long',
    timeStyle: 'long',
    timeZone,
  }).format(new Date(iso));

/** Strokes "x,y x,y;..." as points on the page. */
export const strokesOf = (drawn: string): [number, number][][] =>
  drawn.split(';').map((s) =>
    s.split(' ').map((p): [number, number] => {
      const [x = 0, y = 0] = p.split(',').map(Number);
      return [x, y];
    }),
  );

function certificatePdf(ctx: Ctx, r: Row, e: SignatureEvidence): Buffer {
  const settings = needSettings(ctx);
  return drawPdf(() => {
    const pdf = new PdfWriter();
    pdf.addPage();
    let y = 64;
    const write = (text: string, x: number, size: number, bold = false, gray = 0) => {
      for (const l of wrapText(printable(text, 'the certificate'), RIGHT - x, size, bold)) {
        if (y > BOTTOM) {
          pdf.addPage();
          y = 64;
        }
        pdf.text(l, x, y, { size, bold, gray });
        y += size + 4;
      }
    };
    write('Certificate of electronic signature', LEFT, 16, true);
    y += 10;
    const facts: [string, string][] = [
      ['Document', r.label],
      ['File', r.document_name],
      ['Sent by', settings.businessName],
      ['Signed by', e.name],
      ['Email', e.email],
      [
        'Signed at',
        `${moment(e.signedAt, 'UTC')}\n${moment(e.signedAt, e.timeZone)}, ${e.timeZone}`,
      ],
      [
        'Email check',
        `A one-time code was sent to ${e.email} on ${moment(e.codeSentAt, 'UTC')}. The signer typed it correctly.`,
      ],
      ['Agreed to', `“${e.agreed}”`],
      ['IP address', e.ip ?? 'Not known'],
      ['Browser', e.browser ?? 'Not known'],
      ['Fingerprint of the signed file (SHA-256)', e.sha256],
    ];
    for (const [k, v] of facts) {
      write(k, LEFT, 8, false, 0.4);
      write(v, LEFT, 10.5);
      y += 6;
    }
    write(e.method === 'drawn' ? 'Drawn signature' : 'Typed signature', LEFT, 8, false, 0.4);
    if (e.drawn === null) write(e.name, LEFT, 20);
    else {
      if (y + 80 > BOTTOM) {
        pdf.addPage();
        y = 64;
      }
      const top = y;
      for (const stroke of strokesOf(e.drawn)) {
        pdf.path(stroke.map(([px, py]) => [LEFT + px * 0.36, top + py * 0.36]));
      }
      y += 84;
    }
    y += 10;
    write(
      'What this is: a simple electronic signature with a check of the signer’s email address. It is not a qualified electronic signature. Whether it is enough for a certain document depends on the law that applies to it.',
      LEFT,
      9,
      false,
      0.35,
    );
    write(
      'To check the file: work out its SHA-256 fingerprint and compare it with the one above. If a single character of the file changed, the fingerprint is different. The sender can also check it in SAM.',
      LEFT,
      9,
      false,
      0.35,
    );
    pageNumbers(pdf, r.label.slice(0, 60));
    return pdf.finish(`Certificate: ${r.label}`);
  });
}
