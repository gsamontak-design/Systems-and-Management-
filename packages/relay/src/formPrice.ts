/** The estimate a form shows right after it is sent. The rule comes from the app. */
export interface FormPriceData {
  start: number;
  spreadPercent: number;
  parts: { field: string; is: string | null; amount: number }[];
  currency: string;
  /** Where to book next. */
  book: string | null;
}

const isNumber = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && v >= min && v <= max;

export function isFormPrice(v: unknown): v is FormPriceData {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    isNumber(p.start, 0, 1_000_000) &&
    isNumber(p.spreadPercent, 0, 50) &&
    /^[A-Z]{3}$/.test(String(p.currency)) &&
    (p.book === null || (typeof p.book === 'string' && /^[a-z0-9-]{1,100}$/.test(p.book))) &&
    Array.isArray(p.parts) &&
    p.parts.length <= 200 &&
    (p.parts as Record<string, unknown>[]).every(
      (x) =>
        typeof x.field === 'string' &&
        (x.is === null || typeof x.is === 'string') &&
        isNumber(x.amount, -1_000_000, 1_000_000),
    )
  );
}

/** "$120 to $150". The sum's twin is priceOfAnswers in core/src/forms/formPrice.ts. */
export function estimateText(price: FormPriceData, fields: Record<string, string>): string {
  let sum = price.start;
  for (const p of price.parts) {
    const answer = (fields[p.field] ?? fields[`${p.field}[]`] ?? '').trim();
    if (p.is === null) {
      const n = Number(answer);
      if (Number.isFinite(n) && n > 0) sum += n * p.amount;
    } else if (answer.split('\n').some((a) => a.trim() === p.is)) sum += p.amount;
  }
  const middle = Math.max(0, sum);
  const off = (middle * price.spreadPercent) / 100;
  const format = new Intl.NumberFormat('en', {
    style: 'currency',
    currency: price.currency,
    maximumFractionDigits: 0,
  });
  const low = format.format(Math.round(middle - off));
  const high = format.format(Math.round(middle + off));
  return low === high ? `about ${low}` : `${low} to ${high}`;
}
