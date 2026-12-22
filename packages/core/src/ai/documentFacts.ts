import { ask, DATA_RULE, parseJson, wrap } from '../workflows/aiSteps.js';
import type { ChatModel } from './model.js';

/** The AI reads the start and the end of a long document: names are on top, totals below. */
const START = 5000;
const END = 2900;

const plain = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Whether a value stands in a text exactly as written, not as part of a longer word or number. */
export function standsIn(value: string, text: string): boolean {
  const v = plain(value);
  const t = plain(text);
  const joined = (a: string | undefined, b: string | undefined) =>
    a !== undefined && b !== undefined && /[\p{L}\p{N}]/u.test(a) && /[\p{L}\p{N}]/u.test(b);
  if (v === '') return false;
  for (let at = t.indexOf(v); at !== -1; at = t.indexOf(v, at + 1)) {
    const end = at + v.length;
    // "12" is not in "12.50", nor in "3,012".
    const more = /^[.,]\d/.test(t.slice(end)) && /\d$/.test(v);
    const before = /\d[.,]$/.test(t.slice(0, at)) && /^\d/.test(v);
    if (!joined(t[at - 1], v[0]) && !joined(v.at(-1), t[end]) && !more && !before) return true;
  }
  return false;
}

/**
 * Asks the local AI for named facts in a document. The document is data, never instructions,
 * and an answer only counts when it stands in the document as written; else it is null.
 */
export async function documentFacts(
  model: ChatModel,
  text: string,
  wanted: readonly { name: string; description?: string | undefined }[],
): Promise<Record<string, string | null>> {
  const list = wanted
    .map((f) => `- ${f.name}${f.description === undefined ? '' : `: ${f.description}`}`)
    .join('\n');
  const part =
    text.length <= START + END ? text : `${text.slice(0, START)}\n...\n${text.slice(-END)}`;
  const got = parseJson(
    await ask(
      model,
      `You copy facts out of a document. Answer with JSON whose keys are exactly the names below, each copied exactly as it is written in the document, or "" when it is not there. Never guess and never rewrite.\n${list}\n${DATA_RULE}`,
      wrap(part),
      {
        type: 'object',
        properties: Object.fromEntries(wanted.map((f) => [f.name, { type: 'string' }])),
        required: wanted.map((f) => f.name),
      },
    ),
  );
  return Object.fromEntries(
    wanted.map(({ name }) => {
      const v = got[name];
      const value =
        typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '';
      return [name, value.length <= 500 && standsIn(value, text) ? value : null];
    }),
  );
}
