import { z } from 'zod';
import { isErasedAddress, suppressionReason } from '../channels/consent.js';
import { getContact, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { isSampleContact } from '../start/sampleContact.js';

/** What someone said about being called. A no always wins, over every list and every button. */
export interface CallChoice {
  doNotCall: boolean;
  /** They agreed to messages read by a computer's voice and to adverts on their voicemail. */
  agreed: { at: string; words: string; how: string } | null;
}

export function callChoice(ctx: Ctx, contactId: string): CallChoice {
  const row = ctx.db.prepare('SELECT * FROM call_choices WHERE contact_id = ?').get(contactId) as
    | {
        do_not_call: number;
        agreed_at: string | null;
        agreed_words: string | null;
        agreed_how: string | null;
      }
    | undefined;
  return {
    doNotCall: row?.do_not_call === 1,
    agreed:
      row?.agreed_at == null
        ? null
        : { at: row.agreed_at, words: row.agreed_words ?? '', how: row.agreed_how ?? '' },
  };
}

const schema = z
  .object({
    doNotCall: z.boolean().optional(),
    /** Null takes the agreement back. */
    agreed: z
      .object({
        words: z.string().trim().min(10, 'write what they agreed to').max(1000),
        how: z.string().trim().min(3, 'write how and when they said it').max(300),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export function saveCallChoice(ctx: Ctx, contactId: string, input: unknown): CallChoice {
  const v = parseInput(schema, input, 'choice about calls');
  getContact(ctx, contactId);
  const now = callChoice(ctx, contactId);
  const at = timestamp(ctx);
  const doNotCall = v.doNotCall ?? now.doNotCall;
  const agreed =
    v.agreed === undefined ? now.agreed : v.agreed === null ? null : { at, ...v.agreed };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO call_choices (contact_id, do_not_call, agreed_at, agreed_words, agreed_how, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(contact_id) DO UPDATE SET
           do_not_call = excluded.do_not_call, agreed_at = excluded.agreed_at,
           agreed_words = excluded.agreed_words, agreed_how = excluded.agreed_how,
           updated_at = excluded.updated_at`,
      )
      .run(
        contactId,
        doNotCall ? 1 : 0,
        agreed?.at ?? null,
        agreed?.words ?? null,
        agreed?.how ?? null,
        at,
      );
    if (doNotCall !== now.doNotCall) {
      recordEvent(ctx, {
        type: doNotCall ? 'call.opted_out' : 'call.opted_in',
        contactId,
        source: 'user',
        properties: { by: ctx.actor?.name ?? null },
      });
    }
  })();
  return callChoice(ctx, contactId);
}

/** Why this person is not called at all, or null when they may be. */
export function callBlocker(ctx: Ctx, contact: Contact): string | null {
  if (contact.archivedAt !== null) return 'They are archived';
  if (isSampleContact(ctx, contact.id)) return 'This is a sample contact, not a real person';
  if (contact.phone === null) return 'They have no phone number';
  if (isErasedAddress(ctx, 'sms', contact.phone))
    return 'Their details were erased at their request';
  return callChoice(ctx, contact.id).doNotCall ? 'They asked not to be called' : null;
}

/** For calling many people: a no to texts or adverts counts as well. */
export function listBlocker(ctx: Ctx, contact: Contact): string | null {
  return (
    callBlocker(ctx, contact) ??
    (contact.phone !== null && suppressionReason(ctx, 'sms', contact.phone) !== null
      ? 'They replied STOP to a text'
      : null)
  );
}
