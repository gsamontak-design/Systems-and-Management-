import type { Ctx } from '../crm/context.js';
import type { Db } from '../db/database.js';
import { getTicket, ticketMessages } from './tickets.js';

/**
 * Two people on one ticket: who else has it open, and what came in while somebody was writing.
 * Who is looking is only kept in memory and forgotten after a moment without a sign of life,
 * so a closed laptop never leaves a name behind.
 */
const FORGET_AFTER_MS = 45_000;

interface Looking {
  name: string;
  writing: boolean;
  at: number;
}
const looking = new WeakMap<Db, Map<string, Map<string, Looking>>>();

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
): { others: { name: string; writing: boolean }[]; latest: string | null } {
  getTicket(ctx, ticketId);
  const all = looking.get(whole.db) ?? new Map<string, Map<string, Looking>>();
  looking.set(whole.db, all);
  const now = ctx.now().getTime();
  for (const [ticket, people] of all) {
    for (const [id, p] of people) if (now - p.at > FORGET_AFTER_MS) people.delete(id);
    if (people.size === 0) all.delete(ticket);
  }
  const here = all.get(ticketId) ?? new Map<string, Looking>();
  here.set(me.id, { name: me.name, writing, at: now });
  all.set(ticketId, here);
  return {
    others: [...here]
      .filter(([id]) => id !== me.id)
      .map(([, p]) => ({ name: p.name, writing: p.writing })),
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
