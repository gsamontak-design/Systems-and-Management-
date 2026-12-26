import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { socialConversationOf } from '../channels/socialInbox.js';
import { answerTicket, type AnswerDeps } from './ticketChannels.js';
import { getTicket, listTickets, replyToTicket, type Ticket } from './tickets.js';

/**
 * Linked tickets: several customers reporting the same problem. Each report points at one
 * main ticket, and only one level deep, so solving the main one can answer them all.
 */

/** The tickets that report this problem, oldest first. */
export function linkedTickets(ctx: Ctx, problemId: string): Ticket[] {
  return listTickets(ctx, { problemId, limit: 500 }).items.sort((a, b) => a.number - b.number);
}

/** Links a ticket to the main ticket for its problem, or (with null) unlinks it. */
export function linkTicket(ctx: Ctx, ticketId: string, problemId: string | null): Ticket {
  const t = getTicket(ctx, ticketId);
  if (problemId !== null) {
    const main = getTicket(ctx, problemId);
    if (main.id === t.id) throw new SamError('VALIDATION', 'A ticket can not be linked to itself');
    if (t.mergedInto !== null || main.mergedInto !== null) {
      throw new SamError('CONFLICT', 'A merged ticket can not be linked');
    }
    if (main.problemId !== null) {
      throw new SamError(
        'CONFLICT',
        `Ticket #${String(main.number)} is itself linked to another ticket; link to that one`,
      );
    }
    if (linkedTickets(ctx, t.id).length > 0) {
      throw new SamError(
        'CONFLICT',
        `Ticket #${String(t.number)} has tickets linked to it, so it can not be linked under another`,
      );
    }
  }
  ctx.db
    .prepare('UPDATE tickets SET problem_id = ?, updated_at = ? WHERE id = ?')
    .run(problemId, timestamp(ctx), t.id);
  return getTicket(ctx, t.id);
}

export interface SolvedLinks {
  solved: number;
  /** Answers that were saved but could not be delivered. */
  problems: { number: number; message: string }[];
}

/** Main tickets whose reports are being answered now. */
const answering = new Set<string>();

/**
 * Once the main ticket is solved: answers every report still open and solves it. A customer
 * with several reports gets the message once; it is saved on each of their tickets.
 */
export async function solveLinkedTickets(
  ctx: Ctx,
  problemId: string,
  input: { body: string; author?: string },
  deps: AnswerDeps = {},
): Promise<SolvedLinks> {
  const main = getTicket(ctx, problemId);
  if (main.status !== 'solved' && main.status !== 'closed') {
    throw new SamError('CONFLICT', 'Solve the main ticket first');
  }
  // Sending takes time: a second click meanwhile must not answer anyone twice.
  if (answering.has(problemId)) {
    throw new SamError('CONFLICT', 'The linked tickets are being answered right now');
  }
  answering.add(problemId);
  try {
    const told = new Set<string>();
    const result: SolvedLinks = { solved: 0, problems: [] };
    for (const { id } of linkedTickets(ctx, problemId)) {
      // Read again: sending takes time, and someone may have solved it meanwhile.
      const t = getTicket(ctx, id);
      if (t.status === 'solved' || t.status === 'closed' || t.problemId !== problemId) continue;
      const reply = { ...input, status: 'solved' as const };
      if (t.contactId !== null && told.has(t.contactId)) {
        replyToTicket(ctx, id, reply);
      } else {
        try {
          await answerTicket(ctx, id, reply, deps);
          if (t.contactId !== null) told.add(t.contactId);
        } catch (error) {
          // A social network whose time for answers has passed: solved here, and said below.
          if (getTicket(ctx, id).status !== 'solved' && socialConversationOf(ctx, id) !== null) {
            replyToTicket(ctx, id, reply);
          }
          // The answer itself could not be saved (say, it was empty): nothing changed, so stop.
          if (getTicket(ctx, id).status !== 'solved') throw error;
          result.problems.push({
            number: t.number,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      result.solved += 1;
    }
    return result;
  } finally {
    answering.delete(problemId);
  }
}
