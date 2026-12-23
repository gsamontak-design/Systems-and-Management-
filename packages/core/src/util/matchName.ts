/** The words of a name, without capitals, accents, marks and plural endings. */
function words(text: string): string[] {
  const plain = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return (plain.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map((w) =>
    w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w,
  );
}

/**
 * Which of `names` is meant by `wanted`: the same name, else the only one with all of its
 * words. -1 when that isn't certain.
 */
export function matchName(wanted: string, names: readonly string[]): number {
  const want = words(wanted);
  if (want.length === 0) return -1;
  const all = names.map(words);
  const only = (fits: (name: string[]) => boolean) => {
    const found = all.flatMap((name, i) => (fits(name) ? [i] : []));
    return found.length === 0 ? null : found.length === 1 ? (found[0] ?? -1) : -1;
  };
  return (
    only((name) => name.join(' ') === want.join(' ')) ??
    only((name) => want.every((w) => name.includes(w))) ??
    -1
  );
}
