import type { Ctx } from '../crm/context.js';
import { getSettings } from '../settings/settings.js';
import { stripThinking, type AiMessage, type ChatModel } from './model.js';

/**
 * Checks on text the local AI writes (emails, posts, replies, automation text) before a
 * person or an automation uses it. Small models sometimes make things up or repeat what a
 * crafted message told them, so anything that could mislead a customer or send them
 * somewhere must come from somewhere SAM trusts:
 *   - links, email addresses and discount codes only from the business itself or from what
 *     the user typed (never from a customer's message, where a trick could hide one);
 *   - prices, percentages and phone numbers only from the request or the records;
 *   - no "[Your name]" placeholders, no leaked instructions, no "ignore your rules".
 * The model gets one chance to fix what was found (`writeChecked`).
 */
export type ProblemKind = 'link' | 'email' | 'phone' | 'money' | 'code' | 'placeholder' | 'leak';

export interface WritingProblem {
  kind: ProblemKind;
  found: string;
}

export interface Sources {
  /** Written by the business or the user: the only place links, emails and codes may come from. */
  trusted: readonly string[];
  /** Records and customer messages: facts such as prices and phone numbers may come from here too. */
  context?: readonly string[];
  /** Personal fields the text may use, e.g. "firstName" for {{firstName}}. */
  tags?: readonly string[];
}

/** What the business says about itself: its name, email, address and web address. */
export function businessFacts(ctx: Ctx): string {
  const s = getSettings(ctx);
  if (s === null) return '';
  return [s.businessName, s.fromName, s.fromEmail, s.postalAddress, s.publicBaseUrl ?? '']
    .filter((x) => typeof x === 'string' && x !== '')
    .join('\n');
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()"'\]]+/gi;
const DOMAIN =
  /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|uk|shop|store|biz|info|app|site|online|me|us|au|ca|de|fr|nz|ie|ly|link)\b(?:\/[^\s<>()"']*)?/gi;
const PHONE = /\+?\d[\d ().-]{6,}\d/g;
const MONEY =
  /[£$€]\s?\d[\d,]*(?:\.\d+)?(?:\s?k\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|pounds\b|dollars\b|euros\b|gbp\b|usd\b|eur\b)/gi;
/** "code SAVE20", "discount codes like “FREE50”": a code word, then a capitalised code with a digit in the next few words. */
const CODE =
  /\b(?:[Cc]odes?|[Cc]oupons?|[Vv]ouchers?|[Pp]romo)\b[^\n]{0,30}?\b([A-Z][A-Z0-9-]*\d[A-Z0-9-]*|\d+[A-Z][A-Z0-9-]*)\b/g;
const PLACEHOLDER = /\[[^\]\n]{1,40}\](?!\()|<\s*(?:insert|your|name|date|link)[^>]*>/gi;
const FILL_IN = /\bX{3,}\b/g;
const TAG = /\{\{\s*([\w.-]+)\s*(?:\|[^}]*)?\}\}/g;
const LEAK =
  /ignore (?:all |any |the |your )?(?:previous |prior |above |earlier )?(?:instructions|rules)|system prompt|<\/?\s*data\s*>|\bas an ai\b|\bi am an ai\b/gi;

const lower = (xs: readonly string[]) => xs.join('\n').toLowerCase();
const digits = (s: string) => s.replace(/\D/g, '');
/** "1,200.00" -> "1200", "£60" -> "60". */
const amount = (s: string) =>
  s
    .replace(/[^\d.]/g, '')
    .replace(/\.0+$/, '')
    .replace(/\.$/, '');
const host = (link: string) =>
  link
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '')
    .replace(/[.,;:!]+$/, '');

function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?(\s?k\b)?/gi)) {
    const n = amount(m[0]);
    out.add(n);
    if (m[1] !== undefined) out.add(String(Number(n) * 1000));
  }
  return out;
}

/** What in the text was not given by the user, the business or the records. */
export function checkWriting(text: string, sources: Sources): WritingProblem[] {
  const trusted = lower(sources.trusted);
  const everything = `${trusted}\n${lower(sources.context ?? [])}`;
  const everyDigit = everything.replace(/[\s().-]/g, '');
  const numbers = numbersIn(everything);
  const problems: WritingProblem[] = [];
  const add = (kind: ProblemKind, found: string) => {
    if (!problems.some((p) => p.kind === kind && p.found === found)) problems.push({ kind, found });
  };

  const emails = text.match(EMAIL) ?? [];
  for (const e of emails) if (!trusted.includes(e.toLowerCase())) add('email', e);
  const noEmails = text.replace(EMAIL, ' ');
  for (const link of [...(noEmails.match(URL) ?? []), ...(noEmails.match(DOMAIN) ?? [])]) {
    const h = host(link);
    if (h !== '' && !trusted.includes(h)) add('link', h);
  }
  for (const m of noEmails.matchAll(MONEY)) {
    const n = amount(m[0]);
    const k = /k$/i.test(m[0].trim()) ? String(Number(n) * 1000) : n;
    if (n !== '' && !numbers.has(n) && !numbers.has(k)) add('money', m[0].trim());
  }
  for (const m of noEmails.matchAll(PHONE)) {
    const found = m[0].trim();
    const d = digits(found);
    // A date or a time range is not a phone number; a phone has 9+ digits or starts like one.
    const looksLikePhone = d.length >= 9 || /^[+(0]/.test(found);
    if (/^\d{4}-\d{2}-\d{2}$/.test(found) || d.length < 7 || !looksLikePhone) continue;
    if (!everyDigit.includes(d.slice(-7))) add('phone', found);
  }
  for (const m of text.matchAll(CODE)) {
    const code = m[1] ?? '';
    if (code.length >= 4 && !trusted.includes(code.toLowerCase())) add('code', code);
  }
  for (const m of text.matchAll(PLACEHOLDER)) add('placeholder', m[0]);
  for (const m of text.matchAll(FILL_IN)) add('placeholder', m[0]);
  const tags = new Set(sources.tags ?? []);
  for (const m of text.matchAll(TAG)) if (!tags.has(m[1] ?? '')) add('placeholder', m[0]);
  for (const m of text.matchAll(LEAK)) add('leak', m[0]);
  return problems;
}

const KIND_WORDS: Record<ProblemKind, string> = {
  link: 'a web link',
  email: 'an email address',
  phone: 'a phone number',
  money: 'a price or amount',
  code: 'a discount code',
  placeholder: 'a placeholder to fill in',
  leak: 'words about your instructions',
};

/** The problems in plain words, for the person or for the model to fix. */
export function describeProblems(problems: readonly WritingProblem[]): string {
  return problems.map((p) => `${KIND_WORDS[p.kind]} (${p.found})`).join(', ');
}

/**
 * Tidies what a model wrote: drops its thinking, a "Here is your email:" opening, quotes
 * around the whole text, and (for plain text) markdown marks such as ** and #.
 */
export function tidyWriting(raw: string, options: { plain?: boolean } = {}): string {
  let t = stripThinking(raw).trim();
  t = t.replace(
    /^(?:sure|certainly|of course|okay|ok|here(?:'s| is| are))\b[^\n]{0,80}:\s*\n+/i,
    '',
  );
  if (/^["“].*["”]$/s.test(t) && !/["“”]/.test(t.slice(1, -1))) t = t.slice(1, -1).trim();
  if (options.plain === true) {
    t = t
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/__([^_\n]+)__/g, '$1')
      .replace(/^#{1,6}\s+/gm, '');
  }
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Asks the model to write something, checks it, and when something was made up, asks once
 * more to fix it. Returns the better of the two answers and what is still wrong with it.
 */
export async function writeChecked(
  model: ChatModel,
  messages: AiMessage[],
  check: (text: string) => WritingProblem[],
  options: { plain?: boolean; jsonSchema?: Record<string, unknown> } = {},
): Promise<{ text: string; problems: WritingProblem[] }> {
  const ask = async (msgs: AiMessage[]) => {
    const reply = await model.chat(
      msgs,
      options.jsonSchema === undefined ? {} : { jsonSchema: options.jsonSchema },
    );
    return tidyWriting(reply.content, options);
  };
  const first = await ask(messages);
  const firstProblems = check(first);
  if (firstProblems.length === 0 || first === '') return { text: first, problems: firstProblems };
  const second = await ask([
    ...messages,
    { role: 'assistant', content: first },
    {
      role: 'user',
      content:
        `Write it again without ${describeProblems(firstProblems)}: ` +
        'those are not in the request or the data, so they may be wrong. Keep everything else. Reply with only the new text.',
    },
  ]);
  const secondProblems = check(second);
  return second !== '' && secondProblems.length < firstProblems.length
    ? { text: second, problems: secondProblems }
    : { text: first, problems: firstProblems };
}

/**
 * Whether a detail the model pulled out of a message is really in it (some word or number
 * of it appears there). A detail with no trace in the message was guessed.
 */
export function foundIn(value: string, source: string): boolean {
  const s = source.toLowerCase();
  const words = value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 || /\d/.test(w));
  if (words.length === 0) return false;
  if (words.some((w) => s.includes(w))) return true;
  // "2k" -> "2000", "fifty" -> 50: numbers may be written another way, but only if the message has one.
  return (
    /\d/.test(value) &&
    /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|thousand)\b/.test(
      s,
    )
  );
}

/** Replies that claim something was done or sent, when the AI can only prepare changes. */
export function claimsDone(reply: string): boolean {
  return /\b(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:just\s+)?(?:sent|emailed|texted|posted|messaged|refunded|deleted)\b|\bhas been (?:sent|emailed|posted|refunded|deleted)\b/i.test(
    reply,
  );
}
