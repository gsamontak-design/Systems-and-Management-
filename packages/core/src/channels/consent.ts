import { z } from 'zod';
import { allEmails, getContact, marketingEmail, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { hmacSha256, workspaceSecret } from '../security/secrets.js';
import { isSampleContact } from '../start/sampleContact.js';

/**
 * Who may be messaged. Two layers:
 *  - a subscription per contact and channel (opted in, or unsubscribed), with the legal basis;
 *  - a suppression list by address (unsubscribes, hard bounces, spam complaints), which
 *    always wins, even if the contact is deleted and imported again.
 */
export const CHANNELS = ['email', 'sms', 'whatsapp'] as const;
export type Channel = (typeof CHANNELS)[number];
export const BASES = ['consent', 'legitimate_interest', 'contract', 'withdrawn'] as const;
export type LegalBasis = (typeof BASES)[number];
export const SUPPRESSION_REASONS = ['unsubscribed', 'hard_bounce', 'complaint', 'manual'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export interface Subscription {
  contactId: string;
  channel: Channel;
  status: 'subscribed' | 'unsubscribed';
  basis: LegalBasis;
  source: string;
  updatedAt: string;
}

function normalizeAddress(channel: Channel, address: string): string {
  return (
    (channel === 'email' ? normalizeEmail(address) : normalizePhone(address)) ??
    address.trim().toLowerCase()
  );
}

export function getSubscription(
  ctx: Ctx,
  contactId: string,
  channel: Channel,
): Subscription | null {
  const row = ctx.db
    .prepare('SELECT * FROM subscriptions WHERE contact_id = ? AND channel = ?')
    .get(contactId, channel) as
    | {
        contact_id: string;
        channel: Channel;
        status: Subscription['status'];
        basis: LegalBasis;
        source: string;
        updated_at: string;
      }
    | undefined;
  return row === undefined
    ? null
    : {
        contactId: row.contact_id,
        channel: row.channel,
        status: row.status,
        basis: row.basis,
        source: row.source,
        updatedAt: row.updated_at,
      };
}

/** Reads back a subscription that was just written. */
function savedSubscription(ctx: Ctx, contactId: string, channel: Channel): Subscription {
  const sub = getSubscription(ctx, contactId, channel);
  /* v8 ignore next -- only reached right after the row was written */
  if (sub === null) throw new Error('subscription was not saved');
  return sub;
}

const subscribeInput = z
  .object({
    channel: z.enum(CHANNELS),
    basis: z.enum(['consent', 'legitimate_interest', 'contract']),
    source: z.string().trim().min(1).max(200),
  })
  .strict();

/** Records that a contact agreed to (or may lawfully get) marketing on a channel. */
export function subscribe(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof subscribeInput>,
): Subscription {
  const v = parseInput(subscribeInput, input, 'subscription');
  getContact(ctx, contactId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO subscriptions (contact_id, channel, status, basis, source, updated_at) VALUES (?, ?, 'subscribed', ?, ?, ?)
         ON CONFLICT(contact_id, channel) DO UPDATE SET status = 'subscribed', basis = excluded.basis,
           source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run(contactId, v.channel, v.basis, v.source, timestamp(ctx));
    recordEvent(ctx, {
      type: `${v.channel}.subscribed`,
      contactId,
      source: 'system',
      properties: { basis: v.basis, source: v.source },
    });
  })();
  return savedSubscription(ctx, contactId, v.channel);
}

/**
 * Unsubscribes a contact from marketing on a channel and suppresses their address, so it
 * stays unsubscribed even if the contact is re-imported. For email that is every address they
 * have, and the one the message went to: they asked to stop, not to be written to elsewhere.
 */
export function unsubscribe(
  ctx: Ctx,
  contactId: string,
  channel: Channel,
  source: string,
  /** The email whose link or reply asked for it, so that email's results can count it. */
  messageId?: string,
): Subscription {
  const contact = getContact(ctx, contactId);
  const addresses = channel === 'email' ? allEmails(ctx, contact) : [contact.phone];
  if (channel === 'email' && messageId !== undefined) {
    const sent = ctx.db
      .prepare('SELECT to_address FROM messages WHERE id = ? AND contact_id = ?')
      .get(messageId, contactId) as { to_address: string } | undefined;
    if (sent !== undefined) addresses.push(sent.to_address);
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO subscriptions (contact_id, channel, status, basis, source, updated_at) VALUES (?, ?, 'unsubscribed', 'withdrawn', ?, ?)
         ON CONFLICT(contact_id, channel) DO UPDATE SET status = 'unsubscribed', basis = 'withdrawn',
           source = excluded.source, updated_at = excluded.updated_at`,
      )
      .run(contactId, channel, source, timestamp(ctx));
    for (const address of addresses) {
      if (address !== null) suppress(ctx, channel, address, 'unsubscribed');
    }
    recordEvent(ctx, {
      type: `${channel}.unsubscribed`,
      contactId,
      source: 'system',
      properties: messageId === undefined ? { source } : { source, messageId },
    });
  })();
  return savedSubscription(ctx, contactId, channel);
}

export function suppress(
  ctx: Ctx,
  channel: Channel,
  address: string,
  reason: SuppressionReason,
): void {
  ctx.db
    .prepare(
      'INSERT INTO suppressions (channel, address, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    )
    .run(channel, normalizeAddress(channel, address), reason, timestamp(ctx));
}

export function unsuppress(ctx: Ctx, channel: Channel, address: string): boolean {
  return (
    ctx.db
      .prepare('DELETE FROM suppressions WHERE channel = ? AND address = ?')
      .run(channel, normalizeAddress(channel, address)).changes > 0
  );
}

/**
 * An erased person's address is kept only as a one-way hash (keyed with a secret of this
 * workspace), so SAM can still recognise it without knowing it.
 */
function erasedKey(ctx: Ctx, channel: Channel, address: string): string {
  const secret = workspaceSecret(ctx, 'erasure_hash_key');
  return `erased:${hmacSha256(secret, `${channel}:${normalizeAddress(channel, address)}`)}`;
}

/** Replaces an address on the do-not-send list by its hash, so it is blocked for good. */
export function suppressErased(ctx: Ctx, channel: Channel, address: string): void {
  unsuppress(ctx, channel, address);
  ctx.db
    .prepare(
      "INSERT INTO suppressions (channel, address, reason, created_at) VALUES (?, ?, 'manual', ?) ON CONFLICT DO NOTHING",
    )
    .run(channel, erasedKey(ctx, channel, address), timestamp(ctx));
}

/** Whether anyone was erased on this channel: a quick index check, so the hash is skipped. */
function anyErased(ctx: Ctx, channel: Channel): boolean {
  return (
    ctx.db
      .prepare(
        "SELECT 1 FROM suppressions WHERE channel = ? AND address >= 'erased:' AND address < 'erased;' LIMIT 1",
      )
      .get(channel) !== undefined
  );
}

/** True when the address belongs to someone whose data was erased at their request. */
export function isErasedAddress(ctx: Ctx, channel: Channel, address: string): boolean {
  return (
    anyErased(ctx, channel) &&
    ctx.db
      .prepare('SELECT 1 FROM suppressions WHERE channel = ? AND address = ?')
      .get(channel, erasedKey(ctx, channel, address)) !== undefined
  );
}

export function suppressionReason(
  ctx: Ctx,
  channel: Channel,
  address: string,
): SuppressionReason | null {
  const erased = anyErased(ctx, channel) ? erasedKey(ctx, channel, address) : null;
  const row = ctx.db
    .prepare('SELECT reason FROM suppressions WHERE channel = ? AND address IN (?, ?)')
    .get(channel, normalizeAddress(channel, address), erased) as
    { reason: SuppressionReason } | undefined;
  return row?.reason ?? null;
}

/**
 * Why marketing email may not go to this person, or null. A dead address only stops itself,
 * but someone who unsubscribed or complained at one address isn't emailed at another.
 */
export function marketingSuppression(
  ctx: Ctx,
  contact: Pick<Contact, 'id' | 'email'>,
): SuppressionReason | null {
  const to = marketingEmail(ctx, contact);
  const reasons = allEmails(ctx, contact).map((a) => {
    const reason = suppressionReason(ctx, 'email', a);
    return a !== to && reason === 'hard_bounce' ? null : reason;
  });
  return reasons.find((r) => r !== null) ?? null;
}

/** Takes a person's addresses off the do-not-send list (a dead one they don't use stays on). */
export function allowEmailAgain(ctx: Ctx, contact: Pick<Contact, 'id' | 'email'>): void {
  const used = [contact.email, marketingEmail(ctx, contact)];
  for (const a of allEmails(ctx, contact)) {
    if (used.includes(a) || suppressionReason(ctx, 'email', a) !== 'hard_bounce') {
      unsuppress(ctx, 'email', a);
    }
  }
}

export type SendKind = 'marketing' | 'transactional';

/**
 * Decides whether a message may go out, and if not, why (in plain words).
 * Transactional messages (receipts, password resets) skip the marketing opt-in, but never
 * go to addresses that bounced or complained.
 */
export function sendBlocker(
  ctx: Ctx,
  contactId: string,
  channel: Channel,
  kind: SendKind,
  /** One of their other addresses, when the message goes there. */
  to?: string,
): string | null {
  const contact = getContact(ctx, contactId);
  if (contact.archivedAt !== null) return 'the contact is archived';
  if (isSampleContact(ctx, contactId)) return 'this is a sample contact, not a real person';
  const main = kind === 'marketing' ? marketingEmail(ctx, contact) : contact.email;
  const address = to ?? (channel === 'email' ? main : contact.phone);
  if (address === null)
    return `the contact has no ${channel === 'email' ? 'email address' : 'phone number'}`;
  const suppressed =
    channel === 'email' && kind === 'marketing'
      ? marketingSuppression(ctx, contact)
      : (suppressionReason(ctx, channel, address) ??
        // It is the same phone: STOP to a text, or being erased, counts for WhatsApp too.
        (channel === 'whatsapp' ? suppressionReason(ctx, 'sms', address) : null));
  if (suppressed !== null && (kind === 'marketing' || suppressed !== 'unsubscribed')) {
    return `the address is on the do-not-send list (${suppressed.replace('_', ' ')})`;
  }
  if (kind === 'marketing') {
    const sub = getSubscription(ctx, contactId, channel);
    if (sub?.status !== 'subscribed') {
      return `the contact hasn't agreed to ${channel === 'whatsapp' ? 'WhatsApp' : channel} marketing`;
    }
  }
  return null;
}
