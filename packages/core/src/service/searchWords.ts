import { withinTypos } from '../util/typos.js';

/**
 * Searching by meaning without the internet or another download: words that mean the same,
 * endings ("refunds", "refunded") and slips of the finger ("refnud") all find the article.
 * SAM's AI is a chat model and can't turn text into the numbers "vector search" needs, so for
 * the rest it is asked for other words to try (see searchByMeaning in ai/answerChats.ts).
 */
const LITTLE = new Set(
  (
    'a about am an and any are as at be been but by can could did do does for from get got had has have ' +
    'hello hey hi how i if in into is it its just like me my need of on or our please so some than thank thanks that the ' +
    'their them then there these they this to up us want was we were what when where which who why will with would you your'
  ).split(' '),
);

/** Words customers and businesses use for the same thing. */
const SAME: readonly (readonly string[])[] = [
  ['refund', 'money back', 'reimburse', 'repay'],
  ['return', 'send back', 'bring back', 'exchange', 'swap'],
  ['delivery', 'shipping', 'shipment', 'dispatch', 'postage', 'courier'],
  ['price', 'cost', 'fee', 'charge', 'rate', 'how much'],
  ['pay', 'payment', 'checkout'],
  ['cancel', 'call off', 'terminate'],
  ['appointment', 'booking', 'reservation', 'slot'],
  ['reschedule', 'postpone', 'move my booking', 'change the date'],
  ['open', 'opening hours', 'opening times', 'closed', 'closing time'],
  ['address', 'location', 'directions', 'where are you'],
  ['broken', 'damaged', 'faulty', 'defective', 'not working', 'cracked'],
  ['warranty', 'guarantee'],
  ['password', 'log in', 'login', 'sign in'],
  ['invoice', 'bill', 'receipt'],
  ['discount', 'voucher', 'coupon', 'promo', 'offer'],
  ['subscription', 'membership', 'plan'],
  ['phone', 'telephone', 'ring', 'call you'],
  ['late', 'delayed', 'overdue', 'not arrived'],
  ['staff', 'team', 'employee', 'worker'],
  ['allergy', 'allergic', 'intolerance'],
  ['child', 'children', 'kid', 'kids', 'baby'],
  ['car', 'vehicle', 'van'],
  ['repair', 'fix', 'mend'],
  ['buy', 'purchase', 'order'],
  ['cheap', 'affordable', 'budget'],
  ['wheelchair', 'accessible', 'disabled', 'step-free'],
  ['dog', 'pet', 'cat', 'animal'],
];

/** The words of a text that carry its meaning. */
export function mainWords(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((w) => !LITTLE.has(w)))].slice(0, 12);
}

/** A word without its usual ending; "y" counts as "i", as in the search index. */
const root = (w: string): string =>
  w.length < 4 ? w : w.replace(/(?:ing|ed|es|s|e)$/, '').replace(/y$/, 'i');

/** Whether a text uses a word or phrase, whatever its ending. */
function uses(text: string, entry: string): boolean {
  if (entry.includes(' ')) return text.includes(entry);
  const r = root(entry);
  return (text.match(/[\p{L}\p{N}]+/gu) ?? []).some((w) => root(w) === r);
}

/** Every other way SAM knows of saying what is in the text. */
export function sameMeaning(text: string): string[] {
  const t = text.toLowerCase();
  return [
    ...new Set(
      SAME.filter((g) => g.some((e) => uses(t, e)))
        .flat()
        .filter((e) => !uses(t, e)),
    ),
  ];
}

/** How much of what a text is about (0 to 1) another text also names, in the same or other words. */
export function sharesMeaning(text: string, other: string): number {
  const main = mainWords(text).filter((w) => w.length > 2);
  if (main.length === 0) return 0;
  const low = other.toLowerCase();
  return (
    main.filter((w) => uses(low, w) || sameMeaning(w).some((s) => uses(low, s))).length /
    main.length
  );
}

/** The known word someone meant, or the word itself. `known` holds the index's word stems. */
function meant(word: string, known: readonly string[]): string {
  const r = root(word);
  if (word.length < 4 || known.some((k) => k.startsWith(r) || r === k)) return word;
  const slips = word.length >= 8 ? 2 : 1;
  const near = [...known, ...SAME.flat().filter((e) => !e.includes(' '))];
  return (
    near.find((k) => withinTypos(r, root(k), 1)) ??
    near.find((k) => withinTypos(r, root(k), slips)) ??
    word
  );
}

const quoted = (w: string) => `"${w}"*`;

/**
 * Full-text searches to try one after another, strictest first: every word as typed, then every
 * word or something that means the same, then any of them. Only letters and digits get through,
 * so no search syntax can. `known` is read only when it is needed.
 */
export function* searchesFor(text: string, known: () => readonly string[]): Generator<string> {
  const typed = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12);
  if (typed.length === 0) return;
  yield typed.map(quoted).join(' ');
  const main = mainWords(text);
  if (main.length === 0) {
    yield typed.map(quoted).join(' OR ');
    return;
  }
  const words = known();
  const fixed = main.map((w) => meant(w, words));
  const groups = fixed.map((w, i) => [
    ...new Set([main[i] ?? w, w, ...sameMeaning(w)].map((x) => x.replace(/-/g, ' '))),
  ]);
  yield groups.map((g) => `(${g.map(quoted).join(' OR ')})`).join(' AND ');
  yield [
    ...new Set([...groups.flat(), ...sameMeaning(text)].map((x) => quoted(x.replace(/-/g, ' ')))),
  ].join(' OR ');
}
