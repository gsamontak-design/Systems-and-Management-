/** How many stars (1 to 5) a review says it has ("★★★☆☆", "4-star", "3/5"), or null. */
export function starsInText(text: string): number | null {
  const row = /[★⭐]+/u.exec(text)?.[0];
  if (row !== undefined) return row.length <= 5 ? row.length : null;
  const said =
    /(?<![\d.,])([1-5])[ -]?stars?\b/i.exec(text) ??
    /(?<!\d)([1-5])(?:\/| out of )5(?!\d)/i.exec(text);
  return said === null ? null : Number(said[1]);
}
