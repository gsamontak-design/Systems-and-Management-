import { basename } from 'node:path';
import type { Plugin } from 'vite';
import { findWords } from './findWords.js';
import { TRANSLATED } from '../src/languages/translated.js';

const NAMES = { __t: 't', __tn: 'tn', __tx: 'tx', __txn: 'txn' };

/** Wraps SAM's own words in every screen while it is built (see findWords.ts). */
export function translatable(): Plugin {
  return {
    name: 'sam-languages',
    enforce: 'pre',
    transform(source, id) {
      const file = id.split('?')[0] ?? '';
      if (!/\/src\/.*\.tsx$/.test(file)) return null;
      const lists = TRANSLATED.files.includes(basename(file));
      const { code, found } = findWords(source, file, { lists });
      if (found.length === 0) return null;
      const used = Object.entries(NAMES)
        .filter(([mine]) => code.includes(`${mine}(`))
        .map(([mine, theirs]) => `${theirs} as ${mine}`);
      const up = file.includes('/screens/') ? '../' : './';
      return { code: `import { ${used.join(', ')} } from '${up}language.js'; ${code}`, map: null };
    },
  };
}
