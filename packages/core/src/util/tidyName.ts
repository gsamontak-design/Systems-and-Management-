/** Words that stay small inside a name: "Ludwig van Dyke". */
const SMALL = new Set(['van', 'von', 'de', 'der', 'den', 'da', 'di', 'la', 'le', 'bin']);

/**
 * A person's name with its capitals put right when it was typed all in small letters or all in
 * capitals, or null when it is fine (or is initials, or a script without capitals).
 */
export function tidyName(name: string): string | null {
  const clean = name.trim().replace(/\s+/g, ' ');
  const small = clean.toLowerCase();
  const big = clean.toUpperCase();
  const letters = clean.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 2 || small === big || (clean !== small && clean !== big)) return null;
  if (letters === 2 && clean === big) return null;
  return small.replace(/[^\s'’-]+/gu, (part, at: number) =>
    at > 0 && SMALL.has(part) ? part : part.charAt(0).toUpperCase() + part.slice(1),
  );
}
