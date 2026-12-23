/**
 * Lists the sentences on SAM's screens that have no translation yet.
 *   npm run languages -w @sam/web            how many, by screen
 *   npm run languages -w @sam/web -- de      every one, for one language
 */
import { readdirSync, readFileSync } from 'node:fs';
import { findWords } from './findWords.ts';

const src = new URL('../src/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, src), 'utf8');
const [, , only] = process.argv;
const words = JSON.parse(read(`languages/${only ?? 'de'}.json`)) as Record<string, unknown>;
const listed = read('languages/translated.ts');

let all = 0;
let without = 0;
for (const file of (readdirSync(src, { recursive: true }) as string[]).sort()) {
  if (!file.endsWith('.tsx')) continue;
  const lists = listed.includes(`'${file.split('/').at(-1) ?? ''}'`);
  const { found } = findWords(read(file), file, { lists });
  const missing = found.filter((f) => !Object.hasOwn(words, f.key));
  all += found.length;
  without += missing.length;
  if (missing.length === 0) continue;
  process.stdout.write(`${file}: ${String(missing.length)} of ${String(found.length)}\n`);
  if (only !== undefined)
    for (const f of missing) process.stdout.write(`  ${String(f.line)}: ${f.key}\n`);
}
process.stdout.write(`${String(without)} of ${String(all)} sentences have no translation.\n`);
