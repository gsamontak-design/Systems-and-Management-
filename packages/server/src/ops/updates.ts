import { SamError } from '@sam/core';
import { bool, num, str, type Operation } from '../opkit.js';
import type { AppOptions } from '../api.js';
import type { Updates } from '../updates.js';

function updatesOf(options: AppOptions): Updates {
  if (options.updates === undefined) {
    throw new SamError('CONFLICT', 'Updates are looked after in the running SAM app');
  }
  return options.updates;
}

/** New versions of SAM. The owner only, and only at SAM's own computer. */
export const updateOps: Record<string, Operation> = {
  updates: {
    permission: 'manage_team',
    reads: true,
    run: (_c, _a, { options }) => updatesOf(options).status(),
  },
  lookForUpdate: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => updatesOf(options).look(),
  },
  downloadUpdate: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => updatesOf(options).download(),
  },
  setAutoUpdate: {
    permission: 'manage_team',
    run: (_c, a, { options }) => updatesOf(options).setAuto(bool(a, 'on')),
  },
  updateLater: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => updatesOf(options).later(),
  },
  startUpdateFile: {
    permission: 'manage_team',
    run: (_c, a, { options }) => updatesOf(options).startFile(str(a, 'description')),
  },
  addUpdatePart: {
    permission: 'manage_team',
    // Not in the activity log: one file comes in many pieces, and startUpdateFile is in it.
    reads: true,
    run: (_c, a, { options }) =>
      updatesOf(options).addPart(num(a, 'at'), Buffer.from(str(a, 'data'), 'base64')),
  },
  installUpdate: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => updatesOf(options).install(),
  },
};
