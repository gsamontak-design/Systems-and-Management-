import {
  choosePhonePin,
  cutOffPhone,
  finishPairing,
  isSamError,
  lockPhone,
  openPhoneMessage,
  setPhonePush,
  unlockPhone,
  type CallNote,
  type Ctx,
  type Notification,
  type PhoneMessage,
  type PushPhone,
} from '@sam/core';
import { performOperation, type AppOptions } from './api.js';
import { HttpError } from './http.js';
import { takeSoundPart, wholeSound } from './phoneSounds.js';

/**
 * What a paired phone may ask, answered as the person whose phone it is: the same operations
 * as on the screens, with the same checks. Nothing else can be reached from a phone.
 */
const PHONE_OPS = new Set([
  'tasks',
  'setTaskDone',
  'contacts',
  'contact',
  'search',
  'notifications',
  'approvals',
  'decideApproval',
  'pendingChanges',
  'decideChange',
  'missedCalls',
  'callInfo',
  'saveCallResult',
]);

/** Answers one sealed message. `to` is a code's id ("pair-...") or a phone's channel. */
export async function answerPhone(
  ctx: Ctx,
  options: AppOptions,
  to: string,
  box: string,
): Promise<string> {
  if (to.startsWith('pair-')) return finishPairing(ctx, to, box);
  const m = openPhoneMessage(ctx, to, box);
  try {
    return m.answer({ result: (await perform(ctx, options, m)) ?? null });
  } catch (error) {
    const known = isSamError(error) || error instanceof HttpError;
    return m.answer({ error: known ? error.message : 'Something went wrong in SAM' });
  }
}

async function perform(ctx: Ctx, options: AppOptions, m: PhoneMessage): Promise<unknown> {
  const { phoneId: id, args } = m;
  switch (m.op) {
    case 'hello':
      return { hasPin: m.hasPin, unlocked: m.unlocked, name: m.unlocked ? m.user.name : null };
    case 'choosePin':
      choosePhonePin(ctx, id, args.pin);
      return null;
    case 'unlock':
      return unlockPhone(ctx, id, args.pin);
    case 'lock':
      lockPhone(ctx, id);
      return null;
    case 'forget':
      cutOffPhone(ctx, m.user, id);
      return null;
  }
  if (!m.unlocked) return { locked: true };
  if (m.op === 'push') {
    setPhonePush(ctx, id, args.target ?? null, args.details === true);
    return null;
  }
  if (m.op === 'soundPart') return takeSoundPart(id, args.at, args.data);
  if (m.op === 'soundDone') {
    const sound = { name: args.name, data: wholeSound(id, args.size).toString('base64') };
    const { title, contactId } = args;
    const note = { kind: 'meeting', title, sound, ...(contactId == null ? {} : { contactId }) };
    const made = (await performOperation(
      ctx,
      m.user,
      'addCallNote',
      { note },
      options,
    )) as CallNote;
    // Writing it down goes on by itself; the note says it if that does not work.
    await performOperation(ctx, m.user, 'readCallNote', { id: made.id }, options);
    return { title: made.title };
  }
  if (!PHONE_OPS.has(m.op)) throw new HttpError(404, 'That does not work on a phone');
  return performOperation(ctx, m.user, m.op, args, options);
}

/** What the lock screen says without details: never a name, a number or a word of anyone's. */
const PLAIN: Record<string, string> = {
  'form.submitted': 'New enquiry',
  'email.replied': 'New reply',
  'chat.received': 'New chat message',
  'sms.received': 'New text',
  'whatsapp.received': 'New WhatsApp message',
  'booking.created': 'New booking',
  'ticket.created': 'New ticket',
  'invoice.paid': 'An invoice was paid',
  'task.reminder': 'A task is due',
};
const plain = (type: string) =>
  PLAIN[type] ?? (type.endsWith('.approval_requested') ? 'Something to approve' : 'News in SAM');

/** The one notification for what is new since the phone was last told, or null. */
export async function newsFor(
  ctx: Ctx,
  options: AppOptions,
  phone: PushPhone,
): Promise<{ text: string; until: string } | null> {
  const { items } = (await performOperation(ctx, phone.user, 'notifications', {}, options)) as {
    items: Notification[];
  };
  const fresh = items.filter((n) => n.at > phone.toldUntil);
  const [newest] = fresh;
  if (newest === undefined) return null;
  const more = fresh.length === 1 ? '' : ` (and ${String(fresh.length - 1)} more)`;
  const words = phone.details ? newest.text.slice(0, 200) : plain(newest.type);
  return { text: words + more, until: newest.at };
}
