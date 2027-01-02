import {
  aiLogDays,
  aiPrivacyFields,
  aiStyle,
  checkAiCrowd,
  checkAiSpeed,
  deleteAiTest,
  deleteMemory,
  getAiSpeed,
  listAiQuestions,
  listAiTests,
  listMemories,
  runAiTest,
  saveAiStyle,
  saveAiTest,
  saveMemory,
  setAiLogDays,
  setAiPrivateFields,
  suggestStyle,
} from '@sam/core';
import { as, modelOf, num, obj, optStr, str, type Operation } from '../opkit.js';

/** What the AI knows, may see and has been asked: for the owner and admins. */
export const aiChatOps: Record<string, Operation> = {
  // ---- Who asked the AI what ----
  aiQuestions: {
    permission: 'configure',
    reads: true,
    run: (c, a) => ({ ...listAiQuestions(c, as(a)), days: aiLogDays(c) }),
  },
  setAiLogDays: { permission: 'configure', run: (c, a) => setAiLogDays(c, num(a, 'days')) },

  // ---- How fast it is on this computer ----
  aiSpeed: { permission: 'configure', reads: true, run: (c) => getAiSpeed(c) },
  checkAiSpeed: {
    permission: 'configure',
    run: (c, _a, { options, registry }) => checkAiSpeed(c, modelOf(options), { registry }),
  },

  checkAiCrowd: {
    permission: 'configure',
    run: (c, _a, { options, registry }) => checkAiCrowd(c, modelOf(options), { registry }),
  },

  // ---- Things to remember ----
  aiMemories: { permission: 'configure', reads: true, run: (c) => listMemories(c) },
  saveAiMemory: {
    permission: 'configure',
    run: (c, a) => {
      const id = optStr(a, 'id');
      return saveMemory(c, { text: str(a, 'text'), ...(id === undefined ? {} : { id }) });
    },
  },
  deleteAiMemory: {
    permission: 'configure',
    run: (c, a) => {
      deleteMemory(c, str(a, 'id'));
    },
  },

  // ---- Private details ----
  aiPrivacyFields: { permission: 'configure', reads: true, run: (c) => aiPrivacyFields(c) },
  setAiPrivateFields: {
    permission: 'configure',
    run: (c, a) => setAiPrivateFields(c, as(a.ids)),
  },

  // ---- Writing style ----
  aiStyle: { permission: 'configure', reads: true, run: (c) => aiStyle(c) },
  suggestAiStyle: {
    permission: 'configure',
    reads: true,
    run: (c, a, { options }) => suggestStyle(c, modelOf(options), optStr(a, 'samples')),
  },
  saveAiStyle: {
    permission: 'configure',
    run: (c, a) => saveAiStyle(c, optStr(a, 'note') ?? ''),
  },

  // ---- The owner's own test questions ----
  aiTests: { permission: 'configure', reads: true, run: (c) => listAiTests(c) },
  saveAiTest: { permission: 'configure', run: (c, a) => saveAiTest(c, as(obj(a, 'test'))) },
  deleteAiTest: {
    permission: 'configure',
    run: (c, a) => {
      deleteAiTest(c, str(a, 'id'));
    },
  },
  runAiTest: {
    permission: 'configure',
    run: (c, a, { options, registry }) =>
      runAiTest(c, modelOf(options), str(a, 'id'), { registry }),
  },
};
