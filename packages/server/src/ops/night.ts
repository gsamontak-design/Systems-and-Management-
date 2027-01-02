import {
  closePromise,
  deleteOurWay,
  draftOurWay,
  keepPromise,
  listOurWays,
  listPromises,
  markMorning,
  morningList,
  nightView,
  promiseNote,
  putAway,
  repeatedWork,
  saveNight,
  saveOurWay,
  useOurWay,
} from '@sam/core';
import { bool, obj, optStr, str, type Operation } from '../opkit.js';

/** The morning list, promises, night work and how we do things here. */
export const nightOps: Record<string, Operation> = {
  morningList: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => morningList(c, user.id),
  },
  markMorning: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, whole }) => {
      markMorning(whole ?? c, user.id, obj(a, 'mark'));
    },
  },
  promises: { permission: 'read', reads: true, run: (c) => listPromises(c) },
  promiseNote: { permission: 'read', reads: true, run: (c, a) => promiseNote(c, str(a, 'id')) },
  keepPromise: { permission: 'write', run: (c, a) => keepPromise(c, str(a, 'id'), optStr(a, 'dueOn')) }, // prettier-ignore
  closePromise: {
    permission: 'write',
    run: (c, a) => {
      closePromise(c, str(a, 'id'), bool(a, 'kept'));
    },
  },
  nightWork: {
    permission: 'configure',
    reads: true,
    run: async (c, _a, { options }) =>
      nightView(c, (await options.night?.around()) ?? { power: true, quiet: true }),
  },
  saveNight: { permission: 'configure', run: (c, a) => saveNight(c, obj(a, 'settings')) },
  putAwayFinding: {
    permission: 'configure',
    run: (c, a) => {
      putAway(c, str(a, 'id'));
    },
  },
  ourWays: {
    permission: 'read',
    reads: true,
    run: (c) => ({ ways: listOurWays(c), repeated: repeatedWork(c) }),
  },
  draftOurWay: {
    permission: 'write',
    reads: true,
    run: (c, a, { options }) => draftOurWay(c, options.model ?? null, str(a, 'name')),
  },
  saveOurWay: { permission: 'write', run: (c, a) => saveOurWay(c, obj(a, 'way'), optStr(a, 'id')) },
  deleteOurWay: {
    permission: 'write',
    run: (c, a) => {
      deleteOurWay(c, str(a, 'id'));
    },
  },
  useOurWay: {
    permission: 'write',
    run: (c, a) => useOurWay(c, str(a, 'id'), optStr(a, 'ownerId') ?? null),
  },
  /** How many answers come before this person's in the line for the AI. */
  aiLine: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { user, options }) =>
      options.model?.state?.(user.name) ?? { ahead: null, seconds: null },
  },
};
