/** What to call somebody: their name, else their email address, else "Someone without a name". */
export function personName(c: {
  firstName: string | null;
  lastName: string | null;
  email?: string | null;
}): string {
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ');
  return name || (c.email ?? 'Someone without a name');
}
