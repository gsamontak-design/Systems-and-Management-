import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport, Message } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, oldRelay, relayPublicBaseUrl } from '../relay/relay.js';
import { sendDocumentEmail } from '../revenue/documents.js';
import { leftWords, listPrepaid } from '../revenue/prepaid.js';
import { getSettings } from '../settings/settings.js';
import { formatBookingTime } from './booking.js';
import { linkedPlans, portalPlans, tickFromBuyer, type PortalPlan } from './dealPlans.js';
import {
  keepPortalLetter,
  portalAbout,
  portalAboutSettings,
  type PortalAbout,
} from './portalAbout.js';
import { portalInvoices, portalQuotes, type PortalDocument } from './portalDocuments.js';
import {
  expectPortalUpload,
  portalFiles,
  portalUploads,
  type PortalFile,
  type PortalUpload,
} from './portalFiles.js';
import { addCustomerMessage, createTicket, findTicketByNumber, ticketMessages } from './tickets.js';

/**
 * The customer portal: a private link a customer uses to see their support requests, read
 * the team's answers, reply, and open a new request; to see, accept and pay their own quotes
 * and invoices; to get and send files; and to follow a plan shared with them.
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

/** Whose working private link this is; refuses any other. */
export function portalLinkContact(ctx: Ctx, token: string): string {
  const row = ctx.db
    .prepare('SELECT * FROM portal_links WHERE token_hash = ?')
    .get(hashToken(token)) as Row | undefined;
  if (row === undefined || !live(ctx, row)) {
    throw new SamError('UNAUTHORIZED', 'This portal link has expired or been switched off');
  }
  return row.contact_id;
}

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
  /** Relays from before these were added show the tickets only. */
  quotes: PortalDocument[];
  invoices: PortalDocument[];
  files: PortalFile[];
  uploads: PortalUpload[];
  plans: PortalPlan[];
  /** Their bookings to come. Relays from before these were added leave them out. */
  bookings: { title: string; when: string; where: string | null }[];
  /** Packs and memberships: what is left. Relays from before these were added leave them out. */
  prepaid: { name: string; left: string }[];
  /** What the business knows about them, once the owner lets customers see it. */
  about?: PortalAbout;
  /** Older things were left out, because the page would be too big. */
  shortened?: true;
}

/** A page's contents, before encryption. The relay takes 200,000 characters of base64. */
const MAX_VIEW_BYTES = 149_000;

/** Leaves out the oldest messages, then the oldest of what takes most room, until it fits. */
export function fitPortalView(view: PortalView): PortalView {
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  if (size(view) <= MAX_VIEW_BYTES) return view;
  const v = {
    ...view,
    shortened: true as const,
    tickets: view.tickets.map((t) => ({ ...t, messages: t.messages.slice(-10) })),
    quotes: [...view.quotes],
    invoices: [...view.invoices],
    files: [...view.files],
    ...(view.about === undefined
      ? {}
      : { about: { ...view.about, messages: [...view.about.messages] } }),
  };
  while (size(v) > MAX_VIEW_BYTES) {
    const lists: unknown[][] = [
      ...[v.tickets, v.quotes, v.invoices, v.files],
      v.about?.messages ?? [],
    ];
    const biggest = lists.reduce((a, b) => (size(b) > size(a) ? b : a));
    if (biggest.length === 0) break;
    biggest.pop();
  }
  return v;
}

/**
 * What a contact's portal shows: their own tickets (never internal notes), quotes, invoices,
 * files shared with them and plans. Everything is looked up by this one contact.
 */
export function portalView(ctx: Ctx, contactId: string): PortalView {
  const contact = getContact(ctx, contactId);
  const ids = ctx.db
    .prepare(
      'SELECT id FROM tickets WHERE contact_id = ? ORDER BY updated_at DESC, number DESC LIMIT 50',
    )
    .all(contact.id) as { id: string }[];
  return fitPortalView({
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
    quotes: portalQuotes(ctx, contact.id),
    invoices: portalInvoices(ctx, contact.id),
    files: portalFiles(ctx, contact.id),
    uploads: portalUploads(ctx, contact.id),
    plans: portalPlans(ctx, contact.id),
    bookings: portalBookings(ctx, contact.id),
    prepaid: listPrepaid(ctx, contact.id)
      .filter((p) => p.status !== 'ended' && p.visits > 0)
      .map((p) => ({ name: p.name, left: leftWords(p) })),
    ...(portalAboutSettings(ctx).on ? { about: portalAbout(ctx, contact.id) } : {}),
  });
}

function portalBookings(ctx: Ctx, contactId: string): PortalView['bookings'] {
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  const rows = ctx.db
    .prepare(
      `SELECT title, starts_at, coalesce(video_url, location) AS place FROM bookings
       WHERE contact_id = ? AND status = 'confirmed' AND ends_at > ? ORDER BY starts_at LIMIT 20`,
    )
    .all(contactId, ctx.now().toISOString()) as {
    title: string;
    starts_at: string;
    place: string | null;
  }[];
  return rows.map((r) => ({
    title: r.title,
    when: formatBookingTime(r.starts_at, zone),
    where: r.place,
  }));
}

/** What a plan's own private link shows: the plan and nothing else. */
const planView = (ctx: Ctx, plan: PortalPlan) => ({
  kind: 'plan',
  businessName: getSettings(ctx)?.businessName ?? '',
  name: '',
  updatedAt: ctx.now().toISOString(),
  tickets: [],
  plans: [plan],
});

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
  keepPortalLetter(ctx);
  const views = new Map<string, PortalView>();
  const entries: Entry[] = rows.slice(0, 2000).map((r) => {
    const view = views.get(r.contact_id) ?? portalView(ctx, r.contact_id);
    views.set(r.contact_id, view);
    return { id: r.token_hash, expiresAt: r.expires_at, ...sealPortal(r.token, view) };
  });
  const plans: Entry[] = linkedPlans(ctx)
    .slice(0, 2000)
    .map((p) => ({
      id: hashToken(p.token),
      expiresAt: p.expiresAt,
      ...sealForLink(p.token, PORTAL_INFO, planView(ctx, p.plan)),
    }));
  const [first = [], ...rest] = inParts(entries);
  const answer = await putPortal(conn, { entries: first }, fetchImpl);
  const more = [...rest, ...inParts(plans)].filter((part) => part.length > 0);
  // An older relay would put these in place of the first ones, and can't show a plan.
  if (more.length > 0 && answer.adds !== true) {
    throw oldRelay(rest.length > 0 ? 'this many portal pages' : 'plans by private link');
  }
  for (const part of more) await putPortal(conn, { entries: part, add: true }, fetchImpl);
  return { links: entries.length };
}

interface Entry {
  id: string;
  expiresAt: string;
  iv: string;
  ct: string;
}

/** The relay takes 3 MB at a time, and this many pages. */
const PART_CHARS = 2_800_000;
const PART_ENTRIES = 2000;

export function inParts(entries: Entry[]): Entry[][] {
  const parts: Entry[][] = [[]];
  let room = PART_CHARS;
  for (const e of entries) {
    const size = JSON.stringify(e).length + 1;
    if (size > room || (parts.at(-1)?.length ?? 0) >= PART_ENTRIES) {
      parts.push([]);
      room = PART_CHARS;
    }
    parts.at(-1)?.push(e);
    room -= size;
  }
  return parts;
}

async function putPortal(
  conn: { url: string; siteId: string; pullKey: string },
  body: { entries: Entry[]; add?: true },
  fetchImpl: typeof fetch,
): Promise<{ adds?: unknown }> {
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/portal`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the portal: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return ((await res.json().catch(() => null)) as { adds?: unknown } | null) ?? {};
}

/** The newest thing customers did that changes what portal pages show, to publish it at once. */
export const latestPortalNews = (ctx: Ctx): string =>
  (ctx.db
    .prepare(
      `SELECT max(recorded_at || id) FROM events WHERE type IN ('portal.request', 'portal.file',
         'plan.step', 'quote.accepted', 'quote.declined', 'invoice.paid')`,
    )
    .pluck()
    .get() as string | null) ?? '';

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
      'Use this private link to see your requests, quotes, invoices and files, read our answers and write to us. Please keep it to yourself.',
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
  z
    .object({
      token: z.string().min(20).max(100),
      action: z.literal('file'),
      ticket: z.number().int().positive().nullable(),
      file: z.unknown(),
    })
    .strict(),
  z
    .object({
      token: z.string().min(20).max(100),
      action: z.literal('step'),
      step: z.string().min(1).max(100),
      done: z.boolean(),
    })
    .strict(),
]);

/**
 * Saves what a customer wrote on their portal (from the relay): a reply to one of their own
 * tickets, a new request, a file they sent or a step of a plan they ticked. Whose it is comes
 * from the link alone. Safe to repeat with the same key.
 */
export function receivePortalMessage(
  ctx: Ctx,
  raw: unknown,
  options: { key: string; at?: Date },
): { ticketNumber: number | null } {
  const v = parseInput(answerSchema, raw, 'portal message');
  const row = ctx.db
    .prepare('SELECT * FROM portal_links WHERE token_hash = ?')
    .get(hashToken(v.token)) as Row | undefined;
  if (v.action === 'step' && row === undefined) {
    tickFromBuyer(ctx, { tokenHash: hashToken(v.token) }, v, options);
    return { ticketNumber: null };
  }
  if (row === undefined || !live(ctx, row)) {
    throw new SamError('UNAUTHORIZED', 'This portal link has expired or been switched off');
  }
  if (v.action === 'step') {
    tickFromBuyer(ctx, { contactId: row.contact_id }, v, options);
    return { ticketNumber: null };
  }
  const ownTicket = (number: number) => {
    const t = findTicketByNumber(ctx, number);
    if (t?.contactId !== row.contact_id) {
      throw new SamError('NOT_FOUND', `No ticket #${String(number)} for this customer`);
    }
    return t;
  };
  if (v.action === 'file') {
    const t = v.ticket === null ? null : ownTicket(v.ticket);
    expectPortalUpload(ctx, row.contact_id, t?.id ?? null, v.file, options.at);
    return { ticketNumber: t?.number ?? null };
  }
  if (v.action === 'reply') {
    const t = ownTicket(v.ticket);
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
