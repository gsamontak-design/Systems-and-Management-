import {
  computerFacts,
  confirmPhone,
  getSmsAccount,
  judgeComputer,
  listWebLookups,
  lookUpWeb,
  otherEngineStatus,
  pictureIdea,
  prepareLookup,
  reachPeople,
  reachSettings,
  removeOtherEngine,
  removeReachPerson,
  removeSlackChat,
  SamError,
  saveOtherEngine,
  saveReachSettings,
  saveSlackChat,
  saveWebSearchKey,
  slackChatStatus,
  startPhone,
  startSlackPerson,
  webStatus,
  wordsFromSpeech,
  can,
  type User,
} from '@sam/core';
import { modelOf, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';
import { listenerOf } from './calls.js';

/** Where SAM's AI reaches further: the web, a voice, phones, Slack and another computer. */
const ownerOnly = (user: User, what: string) => {
  if (user.role !== 'owner') throw new SamError('FORBIDDEN', `Only the owner can ${what}`);
};
/** Sound is only taken from a window on this Mac itself, never from a phone or another computer. */
const onThisMac = (origin: string | undefined) =>
  origin === undefined || ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname);

const network = (options: { fetch?: typeof fetch }) =>
  options.fetch === undefined ? {} : { fetch: options.fetch };

export const aiReachOps: Record<string, Operation> = {
  /** What a chat with the AI can offer here. */
  aiHere: {
    permission: 'read',
    reads: true,
    run: async (c, _a, { options, origin, whole }) => {
      const engine = otherEngineStatus(whole ?? c);
      return {
        speak: onThisMac(origin) && (await listenerOf(options).status()).ready,
        elsewhere: engine.on ? engine.address : null,
        web: webStatus(whole ?? c),
      };
    },
  },
  speakToText: {
    permission: 'read',
    reads: true,
    run: (c, a, { options, origin, whole }) => {
      if (!onThisMac(origin)) {
        throw new SamError('FORBIDDEN', 'Speaking to SAM works on the Mac it runs on');
      }
      const workspace = workspaceOf(options, 'Speech can only be written down');
      return wordsFromSpeech(whole ?? c, workspace, listenerOf(options), str(a, 'sound'));
    },
  },

  // ---- The web ----
  prepareWebLookup: {
    permission: 'read',
    reads: true,
    // Everyone's customers count for what may not go out, also those this person can't see.
    run: (c, a, { whole }) => prepareLookup(whole ?? c, str(a, 'question')),
  },
  webLookup: {
    permission: 'read',
    reads: true,
    run: (c, a, { options, whole }) =>
      lookUpWeb(whole ?? c, options.model ?? null, obj(a, 'lookup'), network(options)),
  },
  webLookups: { permission: 'configure', reads: true, run: (c) => listWebLookups(c) },
  saveWebSearchKey: {
    permission: 'configure',
    run: (c, a) => saveWebSearchKey(c, optStr(a, 'key') ?? ''),
  },

  // ---- Asking from a phone or Slack ----
  aiReach: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user, whole }) => {
      const ctx = whole ?? c;
      const texts = getSmsAccount(ctx);
      return {
        settings: reachSettings(ctx),
        slack: slackChatStatus(ctx),
        texts:
          texts === null ? null : { from: texts.from, whatsapp: (texts.whatsappFrom ?? '') !== '' },
        mine: reachPeople(ctx, user.id),
        everyone: can(user, 'configure') ? reachPeople(ctx) : [],
        owner: user.role === 'owner',
      };
    },
  },
  saveAiReach: {
    permission: 'configure',
    run: (c, a, { user }) => saveReachSettings(c, user, obj(a, 'settings')),
  },
  startReachPhone: {
    permission: 'read',
    run: (c, a, { user, options }) => {
      const sms = options.channels?.sms;
      if (sms === undefined || getSmsAccount(c) === null) {
        throw new SamError('CONFLICT', 'Connect Twilio in Settings > Connections first');
      }
      return startPhone(c, user, str(a, 'phone'), sms);
    },
  },
  confirmReachPhone: {
    permission: 'read',
    run: (c, a, { user }) => confirmPhone(c, user, str(a, 'confirmation')),
  },
  startReachSlack: { permission: 'read', run: (c, _a, { user }) => startSlackPerson(c, user) },
  removeReachPerson: {
    permission: 'read',
    run: (c, a, { user }) => {
      removeReachPerson(c, str(a, 'id'), can(user, 'configure') ? undefined : user.id);
    },
  },
  saveSlackChat: {
    permission: 'configure',
    run: (c, a, { user, options }) => {
      ownerOnly(user, 'connect Slack');
      return saveSlackChat(c, obj(a, 'app'), network(options));
    },
  },
  removeSlackChat: { permission: 'configure', run: (c) => removeSlackChat(c) },

  // ---- Which computer the AI works on ----
  aiComputer: {
    permission: 'configure',
    reads: true,
    run: async (c, _a, { options }) => {
      const ai = await options.connections?.aiStatus();
      const own = ai?.elsewhere === null && ai.ready;
      return {
        check: judgeComputer(await computerFacts(options.workspace?.root ?? null), own),
        other: otherEngineStatus(c),
        light: reachSettings(c).light,
      };
    },
  },
  saveOtherEngine: {
    permission: 'configure',
    run: (c, a, { user, options }) => {
      ownerOnly(user, 'use an AI on another computer');
      return saveOtherEngine(c, obj(a, 'engine'), network(options));
    },
  },
  removeOtherEngine: { permission: 'configure', run: (c) => removeOtherEngine(c) },

  pictureIdea: {
    permission: 'write',
    reads: true,
    run: (c, a, { options }) => pictureIdea(c, modelOf(options), str(a, 'about')),
  },
};
