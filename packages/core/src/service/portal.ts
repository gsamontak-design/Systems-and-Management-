import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport, Message } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { sendDocumentEmail } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { addCustomerMessage, createTicket, findTicketByNumber, ticketMessages } from './tickets.js';

/**
 * The customer portal: a private link a customer uses to see their support requests, read
 * the team's answers, reply, and open a new request.
 *
 * Privacy: the link's secret never leaves this computer except in the email to the
 * customer. The relay keeps only the secret's hash and the page's contents encrypted with
 * a key made from the secret, so the relay (and anyone who copies its storage) can't read
 * a customer's tickets. It decrypts them only while showing the page to someone who has
 * the link. Internal notes are never included.
 */
export const PORTAL_INFO = 'sam-portal-v1';

export interface PortalLink {
  id: string;
  contactId: string;
  url: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

interface Row {
  id: string;
  contact_id: string;
  token: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function portalBase(ctx: Ctx): string | null {
  const conn = getRelayConnection(ctx);
  return conn === null ? null : `${relayPublicBaseUrl(conn)}/portal`;
}

const toLink = (ctx: Ctx, r: Row): PortalLink => {
  const base = portalBase(ctx);
  return {
    id: r.id,
    contactId: r.contact_id,
    url: base === null ? null : `${base}/${r.token}`,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
  };
};

/** Makes a new private link for a contact, valid for `days` (default 30). */
export function createPortalLink(
  ctx: Ctx,
  contactId: string,
  options: { days?: number } = {},
): PortalLink {
  const days = parseInput(z.number().int().min(1).max(365), options.days ?? 30, 'link length');
  const contact = getContact(ctx, contactId);
  const token = randomBytes(32).toString('base64url');
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO portal_links (id, contact_id, token, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      contact.id,
      token,
      hashToken(token),
      new Date(ctx.now().getTime() + days * 86_400_000).toISOString(),
      timestamp(ctx),
    );
  return toLink(ctx, ctx.db.prepare('SELECT * FROM portal_links WHERE id = ?').get(id) as Row);
}

export function listPortalLinks(ctx: Ctx, contactId: string): PortalLink[] {
  return (
    ctx.db
      .prepare('SELECT * FROM portal_links WHERE contact_id = ? ORDER BY created_at DESC, id')
      .all(contactId) as Row[]
  ).map((r) => toLink(ctx, r));
}

/** Switches a link off at once. Publish the portal again to remove it from the relay. */
export function revokePortalLink(ctx: Ctx, id: string): PortalLink {
  const row = ctx.db.prepare('SELECT * FROM portal_links WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Portal link', id);
  if (row.revoked_at === null) {
    ctx.db.prepare('UPDATE portal_links SET revoked_at = ? WHERE id = ?').run(timestamp(ctx), id);
  }
  return toLink(ctx, ctx.db.prepare('SELECT * FROM portal_links WHERE id = ?').get(id) as Row);
}

const live = (ctx: Ctx, r: Row) => r.revoked_at === null && r.expires_at > ctx.now().toISOString();

export interface PortalView {
  businessName: string;
  name: string;
  updatedAt: string;
  tickets: {
    number: number;
    subject: string;
    status: string;
    updatedAt: string;
    messages: { from: 'you' | 'team'; body: string; at: string }[];
  }[];
}

/** What a contact's portal shows: their tickets and the messages, never internal notes. */
export function portalView(ctx: Ctx, contactId: string): PortalView {
  const contact = getContact(ctx, contactId);
  const ids = ctx.db
    .prepare(
      'SELECT id FROM tickets WHERE contact_id = ? ORDER BY updated_at DESC, number DESC LIMIT 50',
    )
    .all(contact.id) as { id: string }[];
  return {
    businessName: getSettings(ctx)?.businessName ?? '',
    name: contact.firstName ?? '',
    updatedAt: ctx.now().toISOString(),
    tickets: ids.map(({ id }) => {
      const t = ctx.db
        .prepare('SELECT number, subject, status, updated_at FROM tickets WHERE id = ?')
        .get(id) as { number: number; subject: string; status: string; updated_at: string };
      return {
        number: t.number,
        subject: t.subject,
        status: t.status,
        updatedAt: t.updated_at,
        messages: ticketMessages(ctx, id)
          .filter((m) => m.kind !== 'note')
          .slice(-100)
          .map((m) => ({
            from: m.kind === 'customer' ? ('you' as const) : ('team' as const),
            body: m.body.slice(0, 5000),
            at: m.createdAt,
          })),
      };
    }),
  };
}

/** Encrypts a portal page with a key only the link's holder can make. */
export const sealPortal = (token: string, view: PortalView) =>
  sealForLink(token, PORTAL_INFO, view);

/** Encrypts something with a key made from a link's secret; `info` says what it is for. */
export function sealForLink(
  token: string,
  info: string,
  view: unknown,
): { iv: string; ct: string } {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(token), Buffer.alloc(0), info, 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([
    cipher.update(JSON.stringify(view), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { iv: iv.toString('base64url'), ct: ct.toString('base64url') };
}

/**
 * Sends every live link's page to the relay, encrypted, replacing what was there (so
 * revoked and expired links stop working). Run it after tickets change.
 */
export async function publishPortal(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ links: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const rows = (
    ctx.db.prepare('SELECT * FROM portal_links ORDER BY created_at DESC').all() as Row[]
  ).filter((r) => live(ctx, r));
  const views = new Map<string, PortalView>();
  const entries = rows.slice(0, 2000).map((r) => {
    const view = views.get(r.contact_id) ?? portalView(ctx, r.contact_id);
    views.set(r.contact_id, view);
    return { id: r.token_hash, expiresAt: r.expires_at, ...sealPortal(r.token, view) };
  });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/portal`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the portal: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return { links: entries.length };
}

/** Emails the contact a new private link to their support requests. */
export async function sendPortalLink(
  ctx: Ctx,
  transport: EmailTransport,
  contactId: string,
  options: { days?: number } = {},
): Promise<Message> {
  if (portalBase(ctx) === null) {
    throw new SamError('VALIDATION', 'The relay is not connected yet');
  }
  const contact = getContact(ctx, contactId);
  const link = createPortalLink(ctx, contact.id, options);
  const settings = getSettings(ctx);
  return sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Your support requests with ${settings?.businessName ?? 'us'}`,
    intro: [
      `Hi ${contact.firstName ?? 'there'},`,
      'Use this private link to see your requests, read our answers and write to us. Please keep it to yourself.',
    ],
    table: { text: '', html: '' },
    outro: [
      { label: 'See your requests', url: link.url ?? '' },
      `The link works until ${link.expiresAt.slice(0, 10)}.`,
    ],
  });
}

const answerSchema = z.union([
  z
    .object({
      token: z.string().min(20).max(100),
      action: z.literal('reply'),
      ticket: z.number().int().positive(),
      text: z.string().trim().min(1).max(5000),
    })
    .strict(),
  z
    .object({
      token: z.string().min(20).max(100),
      action: z.literal('new'),
      subject: z.string().trim().min(1).max(300),
      text: z.string().trim().min(1).max(5000),
    })
    .strict(),
]);

/**
 * Saves what a customer wrote on their portal (from the relay): a reply to one of their own
 * tickets, or a new request. Safe to repeat with the same key.
 */
export function receivePortalMessage(
  ctx: Ctx,
  raw: unknown,
  options: { key: string; at?: Date },
): { ticketNumber: number } {
  const v = parseInput(answerSchema, raw, 'portal message');
  const row = ctx.db
    .prepare('SELECT * FROM portal_links WHERE token_hash = ?')
    .get(hashToken(v.token)) as Row | undefined;
  if (row === undefined || !live(ctx, row)) {
    throw new SamError('UNAUTHORIZED', 'This portal link has expired or been switched off');
  }
  if (v.action === 'reply') {
    const t = findTicketByNumber(ctx, v.ticket);
    if (t?.contactId !== row.contact_id) {
      throw new SamError('NOT_FOUND', `No ticket #${String(v.ticket)} for this customer`);
    }
    addCustomerMessage(ctx, t.id, {
      body: v.text,
      externalId: `portal:${options.key}`,
      ...(options.at === undefined ? {} : { at: options.at }),
    });
    return { ticketNumber: t.number };
  }
  const source = `portal:${options.key}`;
  const existing = ctx.db.prepare('SELECT number FROM tickets WHERE source_ref = ?').get(source) as
    { number: number } | undefined;
  if (existing !== undefined) return { ticketNumber: existing.number };
  const t = createTicket(ctx, {
    subject: v.subject,
    body: v.text,
    contactId: row.contact_id,
    channel: 'form',
    sourceRef: source,
  });
  recordEvent(ctx, {
    type: 'portal.request',
    contactId: row.contact_id,
    source: 'api',
    properties: { ticket: t.number, subject: t.subject },
  });
  return { ticketNumber: t.number };
}
