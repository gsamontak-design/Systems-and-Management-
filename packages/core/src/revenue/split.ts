/** Splits a total value into parts proportional to given weights using cumulative rounding. */
export function splitByWeights(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const result: number[] = [];
  let running = 0;
  let previous = 0;
  for (const weight of weights) {
    running += weight;
    const upTo = Math.round((total * running) / sum);
    result.push(upTo - previous);
    previous = upTo;
  }
  return result;
}
