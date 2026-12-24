/** A date as a bank writes it ("3.12.26", "20261203"), as YYYY-MM-DD; null when it is no real date. */
export function bankDay(written: string, order: 'dmy' | 'mdy'): string | null {
  const [date = ''] = written.trim().split(/[T\s]/);
  const first = /^(\d{4})[-/.]?(\d{2})[-/.]?(\d{2})$/.exec(date);
  const last = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})$/.exec(date);
  if (first === null && last === null) return null;
  const [a, b] = [Number(last?.[1]), Number(last?.[3])];
  const [y, m = 0, d = 0] =
    first !== null
      ? [Number(first[1]), Number(first[2]), Number(first[3])]
      : [Number(last?.[4]) + (last?.[4]?.length === 2 ? 2000 : 0), ...(order === 'dmy' ? [b, a] : [a, b])]; // prettier-ignore
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : null;
}
