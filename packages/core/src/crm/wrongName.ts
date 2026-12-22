/** Why a person's name looks wrong, in plain words, or null when it looks fine. */
export function wrongName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes('@')) return 'The name is an email address';
  if (/\d/.test(trimmed)) return 'The name has numbers in it';
  const lower = trimmed.toLowerCase();
  const placeholders = [
    'test',
    'testing',
    'asdf',
    'xxx',
    'n/a',
    'na',
    'none',
    'unknown',
    'null',
    'undefined',
  ];
  if (placeholders.includes(lower)) return 'The name looks like a placeholder';
  if (!/\p{L}/u.test(trimmed)) return 'The name has no letters';
  const upper = trimmed.toUpperCase();
  if ((trimmed.match(/\p{L}/gu)?.length ?? 0) >= 4 && trimmed === upper && trimmed !== lower)
    return 'The name is all in capitals';
  return null;
}
