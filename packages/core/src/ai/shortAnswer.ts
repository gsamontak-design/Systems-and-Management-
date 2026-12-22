import { hideWords } from '../util/hideWords.js';

/**
 * An answer for a phone screen or a Slack message: plain, short, and without email addresses,
 * phone numbers and links, which are there to see in SAM itself.
 */
export function shortAnswer(text: string, max: number): string {
  const plain = hideWords(
    text
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, '[…]')
      .replace(/[*_`#>|]+/g, ' '),
    [],
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const more = ' More in SAM.';
  const cut = plain.slice(0, max - more.length);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (end > cut.length / 2) return cut.slice(0, end + 1) + more;
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).replace(/[,;:]$/, '')}…${more}`;
}
