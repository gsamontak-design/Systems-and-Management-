/** The original email inside a forwarded one. */
export interface ForwardedEmail {
  from: string;
  to: string[];
  subject: string;
  body: string;
}

const addresses = (line: string) =>
  (line.match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+/g) ?? []).map((a) => a.toLowerCase());

/**
 * Finds the block of "From: / Subject: / To:" lines mail apps put above a forwarded email, with
 * or without quote marks, and what comes after it. Null when there is none.
 */
export function forwardedEmail(text: string): ForwardedEmail | null {
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  // "> *From:* Ann" (Outlook, iPhone) reads as "From: Ann".
  const lines = raw.map((l) => l.replace(/^[>\s]*/, '').replace(/^\*([a-z]+):\*/i, '$1:'));
  const named = (line: string, name: string) => line.toLowerCase().startsWith(`${name}:`);
  const start = lines.findIndex(
    (l, i) =>
      named(l, 'from') &&
      addresses(l).length > 0 &&
      lines.slice(i + 1, i + 7).some((next) => named(next, 'subject')),
  );
  if (start === -1) return null;
  const blank = lines.findIndex((l, i) => i > start && l === '');
  const end = blank === -1 ? lines.length : blank;
  const head = lines.slice(start, end);
  return {
    from: addresses(head[0] ?? '')[0] ?? '',
    to: head.filter((l) => named(l, 'to') || named(l, 'cc')).flatMap(addresses),
    subject: (head.find((l) => named(l, 'subject')) ?? '').slice('subject:'.length).trim(),
    body: raw
      .slice(end + 1)
      .map((l) => l.replace(/^>\s?/, ''))
      .join('\n')
      .trim(),
  };
}
