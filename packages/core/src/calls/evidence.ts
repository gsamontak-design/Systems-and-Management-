import { sentences } from '../util/sentences.js';

/**
 * Checks on what the AI says it read in a text: the sentence it points at has to be there, and
 * the value has to be in the text. What can't be found was made up and is left out.
 */
const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The sentence of `text` the AI quoted, in the text's own words, or null when it isn't there. */
export function sentenceIn(text: string, quote: string): string | null {
  const wanted = plain(quote);
  if (wanted.length < 6) return null;
  return (
    sentences(text).find((s) => {
      const own = plain(s);
      return own.includes(wanted) || (own.length >= 12 && wanted.includes(own));
    }) ?? null
  );
}

const digits = (s: string) => s.replace(/\D/g, '');
/** "ann at bloom dot com" as people say it. */
const spoken = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+at\s+/g, '@')
    .replace(/\s+dot\s+/g, '.');

const MONEY: [RegExp, string[]][] = [
  [/£|\bpounds?\b|\bquid\b/i, ['GBP']],
  [/€|\beuros?\b/i, ['EUR']],
  [/\$|\bdollars?\b/i, ['USD', 'AUD', 'CAD', 'NZD']],
  [/₹|\brupees?\b/i, ['INR']],
  [/¥|\byen\b/i, ['JPY']],
];
/** Whether a sentence talks of another currency than this one: £2000 is not $2000. */
export function otherCurrency(sentence: string, currency: string): boolean {
  const said = MONEY.filter(([words]) => words.test(sentence)).flatMap(([, codes]) => codes);
  return said.length > 0 && !said.includes(currency);
}

/** Whether a phone, email, amount or some words are really in the text. */
export function saysValue(
  text: string,
  kind: 'phone' | 'email' | 'amount' | 'words',
  value: string,
): boolean {
  if (value.trim() === '') return false;
  if (kind === 'phone') {
    const d = digits(value);
    return d.length >= 7 && digits(text).includes(d.slice(-9));
  }
  if (kind === 'email') return spoken(text).includes(value.toLowerCase());
  if (kind === 'amount') {
    const times: Record<string, number> = { k: 1000, thousand: 1000, million: 1_000_000 };
    const wanted = Number(value);
    return (
      [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?(k\b|thousand|million)?/gi)].some(
        ([, n = '', unit]) =>
          Number(n.replaceAll(',', '')) * (times[unit?.toLowerCase() ?? ''] ?? 1) === wanted,
      ) || /\b(?:hundred|thousand|million)\b/i.test(text)
    );
  }
  const all = new Set(plain(text).split(' '));
  const words = plain(value).split(' ');
  return words.every((w) => all.has(w)) && words.some((w) => w !== '');
}
