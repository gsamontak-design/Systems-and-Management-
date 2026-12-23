/**
 * Whether the mailbox provider vouches that an email really comes from the address in "From".
 * Anyone can write any address there, so this looks at what the provider itself wrote on the
 * email when it came in (the Authentication-Results line). Only providers whose line is known
 * count, and only the top line: a forger can add their own, but only below it. Anything
 * unusual means "not checked", and then a person looks at the email.
 */

/** What the first word of each provider's own line looks like. Microsoft writes no name. */
const PROVIDERS: Record<string, RegExp | null> = {
  'imap.gmail.com': /^mx\.google\.com$/i,
  'outlook.office365.com': null,
  'imap.mail.yahoo.com': /(^|\.)yahoo\.com$/i,
  'imap.zoho.com': /^mx\.zoho(mail)?\.com$/i,
};

export function isReallyFrom(
  lines: readonly { key: string; line: string }[],
  from: string,
  host: string,
): boolean {
  const provider = PROVIDERS[host.toLowerCase()];
  if (provider === undefined || lines.filter((l) => l.key === 'from').length !== 1) return false;
  const domain = from.slice(from.lastIndexOf('@') + 1).toLowerCase();
  const top = lines.find((l) => l.key === 'authentication-results');
  if (top === undefined || domain === '') return false;
  const text = top.line
    .slice(top.line.indexOf(':') + 1)
    .replace(/\s+/g, ' ')
    .replace(/\([^()]*\)/g, ' ');
  // Quotes and leftover brackets could hide a sender's own words among the provider's.
  if (/["'\\()]/.test(text)) return false;
  const parts = text.split(';').map((p) => p.trim().toLowerCase());
  if (provider !== null && !provider.test((parts.shift() ?? '').split(' ')[0] ?? '')) return false;
  const words = (part: string) => part.split(/\s+/);
  const dmarc = parts.filter((p) => p.startsWith('dmarc='));
  if (dmarc.length > 0) {
    const [first = '', ...rest] = words(dmarc[0] ?? '');
    return dmarc.length === 1 && first === 'dmarc=pass' && rest.includes(`header.from=${domain}`);
  }
  // Without a DMARC policy: signed by the very same domain.
  return parts.some((p) => {
    const [first, ...rest] = words(p);
    return (
      first === 'dkim=pass' &&
      rest.some(
        (w) =>
          w === `header.d=${domain}` || (w.startsWith('header.i=') && w.endsWith(`@${domain}`)),
      )
    );
  });
}
