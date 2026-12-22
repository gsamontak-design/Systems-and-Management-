const median = (numbers: readonly number[]): number => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? high : ((sorted[mid - 1] ?? 0) + high) / 2;
};

/** Whether a number is far from the same weekday in earlier weeks; null when it isn't, or can't be told. */
export function unusual(
  value: number,
  earlier: readonly number[],
): { direction: 'up' | 'down'; usual: number } | null {
  if (earlier.length < 4) return null;
  const usual = median(earlier);
  if (usual < 5) return null;
  const spread = median(earlier.map((x) => Math.abs(x - usual)));
  const gap = Math.abs(value - usual);
  if (gap <= 3 * spread || gap <= 2.2 * Math.sqrt(usual)) return null;
  if (value <= 0.4 * usual) return { direction: 'down', usual };
  if (value >= 2.5 * usual) return { direction: 'up', usual };
  return null;
}
