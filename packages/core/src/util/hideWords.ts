const EMAIL = /[^\s@()<>,;:"']+@[^\s@()<>,;:"']+\.\p{L}{2,}/gu;
/** Nine digits or more, with the signs people put between them; a date has eight. */
const PHONE = /(?<![\p{L}\p{N}])\+?\d(?:[ ()./-]{0,2}\d){8,}(?![\p{L}\p{N}])/gu;

/** Takes email addresses, phone numbers and the given names out of a text. */
export function hideWords(text: string, words: string[]): string {
  const names = words
    .map((w) => w.trim())
    .filter((w) => w.length > 1)
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const known =
    names.length === 0
      ? null
      : new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const plain = text.replace(EMAIL, '[…]').replace(PHONE, '[…]');
  return known === null ? plain : plain.replace(known, '[…]');
}
