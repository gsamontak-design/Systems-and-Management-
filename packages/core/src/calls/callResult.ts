import { z } from 'zod';
import { createTask, type Task } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { CALL_OUTCOMES, logActivity } from '../crm/logging.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { calledBack } from './missedCalls.js';

/**
 * What came of a call, in one small form. A call from someone's own phone can't be seen by SAM, so
 * this is all it knows about it; for a call through Twilio it completes what SAM saw.
 */
const schema = z
  .object({
    contactId: z.string().min(1),
    outcome: z.enum(CALL_OUTCOMES),
    note: z.string().trim().max(5000).optional(),
    minutes: z.number().int().min(0).max(1440).optional(),
    /** Something to do next. */
    task: z
      .object({
        title: z.string().trim().min(1).max(200),
        dueAt: z.iso.datetime({ offset: true }).optional(),
      })
      .strict()
      .optional(),
    /** The call SAM placed through Twilio. */
    callId: z.string().min(1).optional(),
    /** The list this person was called from. */
    listId: z.string().min(1).optional(),
  })
  .strict();

export function saveCallResult(ctx: Ctx, input: unknown): { task: Task | null } {
  const v = parseInput(schema, input, 'result of the call');
  getContact(ctx, v.contactId);
  const at = timestamp(ctx);
  return ctx.db.transaction(() => {
    const placed =
      v.callId === undefined
        ? undefined
        : (ctx.db
            .prepare('SELECT status, event_id FROM phone_calls WHERE id = ? AND contact_id = ?')
            .get(v.callId, v.contactId) as { status: string; event_id: string | null } | undefined);
    if (v.callId !== undefined && placed === undefined) {
      throw new SamError('NOT_FOUND', 'That call was not found');
    }
    if (placed !== undefined && placed.status !== 'ended') {
      throw new SamError('CONFLICT', 'The call is still going on. Save this when it has ended.');
    }
    if (placed?.event_id == null) {
      logActivity(ctx, {
        contactId: v.contactId,
        kind: 'call',
        outcome: v.outcome,
        ...(v.note === undefined ? {} : { notes: v.note }),
        ...(v.minutes === undefined ? {} : { minutes: v.minutes }),
      });
    }
    if (v.callId !== undefined) {
      ctx.db
        .prepare('UPDATE phone_calls SET outcome = ?, said = ? WHERE id = ?')
        .run(v.outcome, v.note ?? null, v.callId);
    }
    if (v.outcome === 'connected' || v.outcome === 'left voicemail') {
      calledBack(ctx, { contactId: v.contactId }, at);
    }
    if (v.listId !== undefined) {
      ctx.db
        .prepare(
          'UPDATE dial_people SET outcome = ?, done_at = ? WHERE list_id = ? AND contact_id = ?',
        )
        .run(v.outcome, at, v.listId, v.contactId);
    }
    const task =
      v.task === undefined
        ? null
        : createTask(ctx, {
            title: v.task.title,
            contactId: v.contactId,
            ...(v.task.dueAt === undefined ? {} : { dueAt: v.task.dueAt, remindAt: v.task.dueAt }),
            ...(ctx.actor?.kind === 'user' ? { ownerId: ctx.actor.id } : {}),
          });
    return { task };
  })();
}
