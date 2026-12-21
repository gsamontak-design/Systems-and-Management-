/**
 * The readable words of a web page. Pages are untrusted, so this only ever takes text out:
 * the result is plain text and is never shown or stored as HTML.
 */
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  pound: '£',
  euro: '€',
};

function decodeEntity(whole: string, name: string): string {
  if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? whole;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/** Turns &amp; and the like into characters, once; names it doesn't know are left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|\w{2,8});/gi, decodeEntity);
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      // Left open (a page cut off at the size limit), these run to the end.
      .replace(/<(script|style|noscript|template|svg|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
      .replace(
        /<\/?(?:br|p|div|li|tr|h[1-6]|section|article|header|footer|ul|ol|table|blockquote)\b[^<>]*>/gi,
        '\n',
      )
      .replace(/<[^<>]*>/g, ''),
    // Last and all at once, so "&amp;lt;" becomes "&lt;" and never a tag.
  )
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

export function pageTitle(html: string): string {
  const title = /<title\b[^<>]*>([\s\S]*?)<\/title/i.exec(html)?.[1] ?? '';
  return htmlToText(title).replaceAll('\n', ' ');
}
