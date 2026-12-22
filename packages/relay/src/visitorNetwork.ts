/** An address as it is, or the first half of an IPv6 one: a home has a whole half to itself. */
export function visitorNetwork(ip: string): string {
  const address = ip.trim().toLowerCase();
  if (!address.includes(':')) return address;
  const [head = '', tail = ''] = address.split('::');
  const groups = (part: string) => part.split(':').filter((g) => g !== '');
  const first = groups(head);
  const missing = Math.max(0, 8 - first.length - groups(tail).length);
  return [...first, ...Array<string>(missing).fill('0'), ...groups(tail)].slice(0, 4).join(':');
}
