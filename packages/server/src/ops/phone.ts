import { createTwilioPhone } from '@sam/channels';
import {
  addMissedCall,
  aiCallsToday,
  listAiCalls,
  addVoiceMessage,
  callBlocker,
  callChoice,
  callLists,
  callNumbers,
  callNumbersByPerson,
  callsToday,
  DEFAULT_NOTICE,
  DEFAULT_TEXT,
  deleteCallList,
  deleteVoiceMessage,
  DIAL_CODES,
  dialNumber,
  endCall,
  getContact,
  getSmsAccount,
  leaveMessage,
  makeCallList,
  markCalledBack,
  messageBlocker,
  missedCalls,
  missedFigures,
  nextCall,
  numbersInExample,
  ongoingCall,
  ownPhone,
  phoneCalls,
  phoneMenu,
  phoneSettings,
  previewPhoneMenu,
  publishPhoneMenu,
  removeMissedSender,
  restorePhoneNumber,
  SamError,
  saveCallChoice,
  saveCallResult,
  saveMissedSender,
  saveOwnPhone,
  savePhoneMenu,
  savePhoneSettings,
  skipOnList,
  startCall,
  voiceMessages,
  type Ctx,
  type PhoneLine,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { obj, optStr, str, type Operation } from '../opkit.js';

/**
 * Phoning: with someone's own phone (free, nothing to set up), the list of missed calls to call
 * back, and what the business's own Twilio number adds.
 */
export function phoneLine(ctx: Ctx, fetcher?: typeof fetch): PhoneLine | null {
  const account = getSmsAccount(ctx);
  return account === null
    ? null
    : createTwilioPhone({ account, ...(fetcher === undefined ? {} : { fetch: fetcher }) });
}

function lineOf(ctx: Ctx, options: AppOptions): PhoneLine {
  const line = phoneLine(ctx, options.fetch);
  if (line === null) {
    throw new SamError('CONFLICT', 'Connect your Twilio account in Settings > Connections first');
  }
  return line;
}

const names = new Intl.DisplayNames(['en'], { type: 'region' });
const COUNTRIES = Object.entries(DIAL_CODES)
  .map(([id, code]) => ({ id, name: names.of(id) ?? id, code: `+${code}` }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** What the Call card of one person shows. */
function callInfo(c: Ctx, contactId: string, userId: string) {
  const contact = getContact(c, contactId);
  const settings = phoneSettings(c);
  const twilio = settings.twilio !== null && getSmsAccount(c) !== null;
  return {
    phone: contact.phone,
    // Without a country, the phone app still knows what to do with a number from here.
    dial:
      contact.phone === null
        ? null
        : (dialNumber(contact.phone, settings.country) ?? contact.phone),
    blocked: callBlocker(c, contact),
    choice: callChoice(c, contactId),
    twilio,
    myPhone: ownPhone(c, userId),
    records: twilio && settings.twilio?.record === true,
    ongoing: ongoingCall(c, userId),
    calls: phoneCalls(c, { contactId }).slice(0, 5),
    messages: twilio
      ? voiceMessages(c).map((m) => ({
          id: m.id,
          name: m.name,
          blocked: messageBlocker(c, m, contactId),
        }))
      : [],
  };
}

export const phoneOps: Record<string, Operation> = {
  phone: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => ({
      settings: phoneSettings(c),
      texts: getSmsAccount(c) !== null,
      myPhone: ownPhone(c, user.id),
      today: callsToday(c),
      countries: COUNTRIES,
      standard: { notice: DEFAULT_NOTICE, text: DEFAULT_TEXT },
    }),
  },
  savePhone: { permission: 'configure', run: (c, a) => savePhoneSettings(c, obj(a, 'settings')) },
  saveMyPhone: {
    permission: 'write',
    run: (c, a, { user }) => ({ myPhone: saveOwnPhone(c, user.id, optStr(a, 'phone') ?? '') }),
  },
  /** The numbers in the business's Twilio account that can be called. */
  phoneNumbers: {
    permission: 'configure',
    reads: true,
    run: async (c, _a, { options }) =>
      (await lineOf(c, options).numbers()).map(({ sid, number, name }) => ({ sid, number, name })),
  },

  // ---- Missed calls ----
  missedCalls: {
    permission: 'read',
    reads: true,
    run: (c) => ({ waiting: missedCalls(c), figures: missedFigures(c) }),
  },
  addMissedCall: { permission: 'write', run: (c, a) => addMissedCall(c, obj(a, 'call')) },
  markCalledBack: { permission: 'write', run: (c, a) => markCalledBack(c, str(a, 'id')) },
  numbersInExample: {
    permission: 'configure',
    reads: true,
    run: (c, a) => numbersInExample(c, str(a, 'text')),
  },
  saveMissedSender: {
    permission: 'configure',
    run: (c, a) =>
      saveMissedSender(c, { address: str(a, 'address'), before: optStr(a, 'before') ?? null }),
  },
  removeMissedSender: {
    permission: 'configure',
    run: (c, a) => removeMissedSender(c, str(a, 'address')),
  },

  // ---- Calling ----
  callInfo: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => callInfo(c, str(a, 'contactId'), user.id),
  },
  saveCallResult: { permission: 'write', run: (c, a) => saveCallResult(c, obj(a, 'result')) },
  saveCallChoice: {
    permission: 'write',
    run: (c, a) => saveCallChoice(c, str(a, 'contactId'), obj(a, 'choice')),
  },
  startCall: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      startCall(c, lineOf(c, options), user.id, str(a, 'contactId')),
  },
  hangUp: {
    permission: 'write',
    run: (c, a, { user, options }) => endCall(c, lineOf(c, options), user.id, str(a, 'id')),
  },
  leaveVoicemail: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      leaveMessage(c, lineOf(c, options), user.id, str(a, 'id'), str(a, 'message')),
  },
  voiceMessages: { permission: 'read', reads: true, run: (c) => voiceMessages(c) },
  addVoiceMessage: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      addVoiceMessage(c, lineOf(c, options), user.id, obj(a, 'message')),
  },
  deleteVoiceMessage: {
    permission: 'write',
    run: (c, a, { options }) => deleteVoiceMessage(c, lineOf(c, options), str(a, 'id')),
  },

  // ---- Call lists ----
  callLists: { permission: 'read', reads: true, run: (c) => callLists(c) },
  makeCallList: { permission: 'write', run: (c, a) => makeCallList(c, obj(a, 'list')) },
  deleteCallList: {
    permission: 'write',
    run: (c, a) => {
      deleteCallList(c, str(a, 'id'));
    },
  },
  nextOnCallList: { permission: 'read', reads: true, run: (c, a) => nextCall(c, str(a, 'id')) },
  skipOnCallList: {
    permission: 'write',
    run: (c, a) => skipOnList(c, str(a, 'id'), str(a, 'contactId')),
  },

  // ---- Numbers from what was said ----
  callNumbers: { permission: 'read', reads: true, run: (c, a) => callNumbers(c, str(a, 'noteId')) },
  callNumbersByPerson: { permission: 'read', reads: true, run: (c) => callNumbersByPerson(c) },

  // ---- The phone menu ----
  phoneMenu: { permission: 'configure', reads: true, run: (c) => phoneMenu(c) },
  savePhoneMenu: { permission: 'configure', run: (c, a) => savePhoneMenu(c, obj(a, 'menu')) },
  previewPhoneMenu: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => previewPhoneMenu(c, lineOf(c, options)),
  },
  publishPhoneMenu: {
    permission: 'configure',
    run: async (c, a, { options }) => {
      const state = await publishPhoneMenu(c, lineOf(c, options), str(a, 'seen'));
      // Lets the relay pass calls on to the AI, or stops it; tried again by itself when it fails.
      await options.outside?.sync().catch(() => undefined);
      return state;
    },
  },
  restorePhoneNumber: {
    permission: 'configure',
    run: async (c, _a, { options }) => {
      const state = await restorePhoneNumber(c, lineOf(c, options));
      await options.outside?.sync().catch(() => undefined);
      return state;
    },
  },
  /** Calls the AI took, and what they cost today by SAM's count. */
  aiCalls: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      today: aiCallsToday(c),
      calls: listAiCalls(c).map(({ turns: _turns, offered: _offered, ...call }) => ({
        ...call,
        name:
          call.contactId === null
            ? null
            : [getContact(c, call.contactId).firstName, getContact(c, call.contactId).lastName]
                .filter(Boolean)
                .join(' ') || null,
      })),
    }),
  },
};
