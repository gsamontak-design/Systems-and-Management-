import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { findContactByEmail } from '../crm/contacts.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import type { Settings } from '../settings/settings.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { suppress, suppressionReason, unsubscribe } from './consent.js';
import { getMailbox, listMailboxes, senderFor, type Sender } from './mailboxes.js';

/**
 * Marketing email through a mail service (Amazon SES, Postmark), while normal email keeps
 * leaving from the business's own mailbox. The service is one more mailbox that only sends.
 * Answers go to the normal address. The first weeks go slowly, so the service and the
 * receivers learn to trust the sender.
 */
interface Bulk {
  mailboxId: string;
  since: string;
}
const KEY = 'bulk_mail';
/** 50 an hour on the first day, twice as many each day, and no limit of its own after 10 days. */
const FIRST = 50;
const DAYS = 10;
const DAY = 86_400_000;

const saved = (ctx: Ctx) => readMeta(ctx, KEY) as Bulk | null;

export function bulkMailbox(ctx: Ctx): (Bulk & { limit: number | null }) | null {
  const b = saved(ctx);
  // Its mailbox was disconnected, or needs its password again.
  if (b === null || !listMailboxes(ctx).some((m) => m.id === b.mailboxId && m.email !== null)) {
    return null;
  }
  const days = Math.floor((ctx.now().getTime() - Date.parse(b.since)) / DAY);
  return { ...b, limit: days >= DAYS ? null : FIRST * 2 ** days };
}

export function setBulkMailbox(ctx: Ctx, mailboxId: string | null): void {
  if (mailboxId === null) {
    writeMeta(ctx, KEY, null);
    return;
  }
  if (getMailbox(ctx, mailboxId).isDefault) {
    throw new SamError('CONFLICT', 'Your default mailbox sends everything already');
  }
  const had = saved(ctx);
  writeMeta(ctx, KEY, {
    mailboxId,
    since: had?.mailboxId === mailboxId ? had.since : timestamp(ctx),
  });
}

export const warmUpLimit = (ctx: Ctx): number | null => bulkMailbox(ctx)?.limit ?? null;

export function bulkSender(ctx: Ctx, settings: Settings): Sender | null {
  const b = bulkMailbox(ctx);
  if (b === null) return null;
  return {
    ...senderFor(ctx, settings, { mailboxId: b.mailboxId }),
    replyTo: settings.replyTo ?? settings.fromEmail,
  };
}

const refusedSchema = z.object({
  Suppressions: z.array(z.object({ EmailAddress: z.string(), SuppressionReason: z.string() })),
});

/**
 * Asks Postmark who may not be emailed any more: dead addresses, complaints, and people who
 * unsubscribed with Postmark's own link. (Amazon SES emails its bounces to the sender, where
 * replies.ts finds them.)
 */
export async function takePostmarkRefusals(
  ctx: Ctx,
  account: { token: string; stream: string },
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const list = parseInput(
    refusedSchema,
    await askPostmark(
      `/message-streams/${encodeURIComponent(account.stream)}/suppressions/dump`,
      account.token,
      fetchImpl,
    ),
    'answer from Postmark',
  ).Suppressions;
  return ctx.db.transaction(() => {
    let n = 0;
    for (const { EmailAddress: address, SuppressionReason: why } of list) {
      if (suppressionReason(ctx, 'email', address) !== null) continue;
      n++;
      const contact = findContactByEmail(ctx, address);
      if (why === 'ManualSuppression' && contact !== null) {
        unsubscribe(ctx, contact.id, 'email', 'postmark');
        continue;
      }
      const hard = why === 'HardBounce';
      const reason = hard ? 'hard_bounce' : why === 'SpamComplaint' ? 'complaint' : 'unsubscribed';
      suppress(ctx, 'email', address, reason);
      if (hard && contact !== null) {
        recordEvent(ctx, {
          type: 'email.bounced',
          contactId: contact.id,
          source: 'system',
          properties: { address, hard, status: null, messageId: null },
        });
      }
    }
    return n;
  })();
}

async function askPostmark(path: string, token: string, fetchImpl: typeof fetch) {
  const res = await fetchImpl(`https://api.postmarkapp.com${path}`, {
    headers: { Accept: 'application/json', 'X-Postmark-Server-Token': token },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401) {
    throw new SamError('VALIDATION', 'Postmark refused the token. Copy the “Server API token” again.'); // prettier-ignore
  }
  if (!res.ok) throw new SamError('CONFLICT', `Postmark answered ${String(res.status)}`);
  return await res.json();
}

/** The part of Postmark that is meant for marketing email. */
export async function postmarkStream(token: string, fetchImpl: typeof fetch): Promise<string> {
  const { MessageStreams } = parseInput(
    z.object({ MessageStreams: z.array(z.object({ ID: z.string() })) }),
    await askPostmark('/message-streams?MessageStreamType=Broadcasts', token, fetchImpl),
    'answer from Postmark',
  );
  const id = MessageStreams[0]?.ID;
  if (id === undefined) {
    throw new SamError('CONFLICT', 'Make a “Broadcasts” message stream in Postmark first');
  }
  return id;
}
