import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listAddonKeys, makeAddonKey, SamError, stopAddonKey, writeZip } from '@sam/core';
import { Download, str, type Operation } from '../opkit.js';

/** The browser add-on: its files, and the browsers that may use it. */
export const addonOps: Record<string, Operation> = {
  addonKeys: {
    permission: 'write',
    reads: true,
    run: (c, _a, { user }) => listAddonKeys(c, user),
  },
  makeAddonKey: {
    permission: 'write',
    run: (c, a, { user }) => makeAddonKey(c, user, str(a, 'name')),
  },
  stopAddonKey: {
    permission: 'write',
    run: (c, a, { user }) => {
      stopAddonKey(c, user, str(a, 'id'));
    },
  },
  addonFiles: {
    permission: 'write',
    reads: true,
    run: async (_c, _a, { options }) => {
      if (options.webDir === undefined) throw new SamError('CONFLICT', 'The add-on is not here');
      const dir = join(options.webDir, 'browser-add-on');
      const names = (await readdir(dir)).filter((n) => /^[a-z]+\.(html|css|js|json)$/.test(n));
      const parts: Record<string, Buffer> = {};
      for (const n of names) parts[`save-to-sam/${n}`] = await readFile(join(dir, n));
      return new Download('save-to-sam.zip', writeZip(parts));
    },
  },
};
