const PREFIXES = new Set(['caldav', 'dav', 'cal', 'calendar']);

/**
 * Whether the calendar's password may go to host `next`, when the owner typed `typed`: the same
 * server, one under it, or (iCloud moves people from caldav. to p42-caldav.) one of its family.
 */
export function mayFollowTo(typed: string, next: string): boolean {
  const t = typed.toLowerCase();
  const n = next.toLowerCase();
  if (n === t || n.endsWith(`.${t}`)) return true;
  const [first = '', ...others] = t.split('.');
  const rest = others.join('.');
  // Never a whole ending that strangers share, like co.uk.
  if (!PREFIXES.has(first) || others.length < 2) return false;
  if (others.length === 2 && (others[0] ?? '').length <= 3) return false;
  return n === rest || n.endsWith(`.${rest}`);
}
