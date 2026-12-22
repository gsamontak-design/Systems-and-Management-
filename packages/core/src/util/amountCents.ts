/** One amount of money, however it is written ("£1,234.56", "1.234,56 €"), in whole cents. */
export function amountCents(text: string): number | null {
  const t = text.replace(/^[^\d-]+|[^\d]+$/g, '');
  const m = /^(\d{1,3}(?:([ ,.])\d{3})(?:\2\d{3})*|\d+)(?:([.,])(\d{1,2}))?$/.exec(t);
  if (m === null) return null;
  const [, whole = '', thousands, decimal, decimals = ''] = m;
  if (thousands !== undefined && thousands === decimal) return null;
  return Number(whole.replace(/\D/g, '') + decimals.padEnd(2, '0'));
}
