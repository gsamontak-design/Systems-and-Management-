import type { Ctx } from '../crm/context.js';
import { lookingAt, type OtherPerson } from '../team/presence.js';
import { getTicket, ticketMessages } from './tickets.js';

/** Two people on one ticket: who else has it open, and what came in while somebody was writing. */

/**
 * Says that this person has the ticket open, and tells who else has. `ctx` decides whether they
 * may see the ticket; `whole` is the ordinary connection, which everyone shares.
 */
export function ticketPresence(
  ctx: Ctx,
  ticketId: string,
  me: { id: string; name: string },
  writing: boolean,
  whole: Ctx = ctx,
): { others: OtherPerson[]; latest: string | null } {
  getTicket(ctx, ticketId);
  return {
    others: lookingAt(whole, `ticket:${ticketId}`, me, writing),
    latest: ticketMessages(ctx, ticketId).at(-1)?.id ?? null,
  };
}

/**
 * What someone sending an answer has not seen: a colleague's answer or a new message from the
 * customer after `seen` (the last message on their screen, or null), in plain words.
 */
export function unseenOnTicket(
  ctx: Ctx,
  ticketId: string,
  seen: string | null,
  me: string,
): string | null {
  const messages = ticketMessages(ctx, ticketId);
  const newer = messages
    .slice(messages.findIndex((m) => m.id === seen) + 1)
    .filter((m) => m.kind === 'customer' || (m.kind === 'reply' && m.author !== me))
    .at(-1);
  if (newer === undefined) return null;
  return newer.kind === 'customer'
    ? 'The customer wrote again while you were writing.'
    : `${newer.author ?? 'Someone'} answered this customer while you were writing.`;
}
