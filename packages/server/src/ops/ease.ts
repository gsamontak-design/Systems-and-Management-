import { arch, release } from 'node:os';
import {
  awakeGaps,
  lastMorningCheck,
  saveSimpleView,
  SamError,
  simpleView,
  type SimpleView,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { bool, type Operation } from '../opkit.js';
import type { StaysOnSwitches } from '../staysOn.js';

function switches(options: AppOptions): StaysOnSwitches {
  if (options.staysOn === undefined) {
    throw new SamError('CONFLICT', 'This works in the running SAM app');
  }
  return options.staysOn;
}

/** The simple view, keeping SAM running, and getting help. */
export const easeOps: Record<string, Operation> = {
  simpleView: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }): SimpleView | null => simpleView(c, user.id),
  },
  saveSimpleView: {
    permission: 'read',
    run: (c, a, { user }) => saveSimpleView(c, user.id, a.view),
  },
  staysOn: {
    permission: 'configure',
    reads: true,
    run: async (c, _a, { options }) => ({
      switches: options.staysOn === undefined ? null : await options.staysOn.status(),
      gaps: awakeGaps(c),
      check: lastMorningCheck(c),
    }),
  },
  setOpenAtLogin: {
    permission: 'configure',
    run: (_c, a, { options }) => switches(options).setLogin(bool(a, 'on')),
  },
  setStayAwake: {
    permission: 'configure',
    run: (_c, a, { options }) => switches(options).setAwake(bool(a, 'on')),
  },
  /** What a report for help says about this copy of SAM. Never anything about customers. */
  aboutThisSam: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { options }) => ({
      version: options.about?.version ?? null,
      build: options.about?.build ?? null,
      support: options.about?.support ?? null,
      system: `${process.platform} ${release()} ${arch()}`,
    }),
  },
};
