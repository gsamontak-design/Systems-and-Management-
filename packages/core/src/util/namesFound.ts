/** Lower case, without accents and punctuation, so "Petal & Co." is "petal and co". */
const plain = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replaceAll('&', ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The names that are in a text as whole words, in the order they first come. */
export function namesFound(text: string, names: readonly string[]): string[] {
  const all = ` ${plain(text)} `;
  return names
    .map((name) => ({ name, at: plain(name) === '' ? -1 : all.indexOf(` ${plain(name)} `) }))
    .filter((n) => n.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((n) => n.name);
}
