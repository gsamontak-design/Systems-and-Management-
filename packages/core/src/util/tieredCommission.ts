/**
 * Commission in whole cents on an amount, with rates in hundredths of a percent. Tiers are
 * bands, like tax: each part of the amount is paid at the rate of its own band.
 */
export function tieredCommission(
  baseCents: number,
  rateBp: number,
  tiers: readonly { fromCents: number; rateBp: number }[],
): number {
  const bands = [{ fromCents: 0, rateBp }, ...tiers.toSorted((a, b) => a.fromCents - b.fromCents)];
  const sum = bands.reduce((n, band, i) => {
    const end = Math.min(baseCents, bands[i + 1]?.fromCents ?? baseCents);
    return n + Math.max(0, end - band.fromCents) * band.rateBp;
  }, 0);
  return Math.round(sum / 10_000);
}
