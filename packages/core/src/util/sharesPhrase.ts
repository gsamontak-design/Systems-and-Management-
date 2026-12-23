/** Whether `words` words in a row of text `a` also appear in a row in text `b`. */
export function sharesPhrase(a: string, b: string, words: number): boolean {
  const split = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const from = split(a);
  const inside = ` ${split(b).join(' ')} `;
  return from.some(
    (_w, i) =>
      i + words <= from.length && inside.includes(` ${from.slice(i, i + words).join(' ')} `),
  );
}
