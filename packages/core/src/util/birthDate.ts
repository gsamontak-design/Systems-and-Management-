import { spokenDate } from './spokenDate.js';

const valid = (y: number, m: number, d: number): string | null => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? date.toISOString().slice(0, 10)
    : null;
};

/**
 * The date of birth in a message, as YYYY-MM-DD: none, one, or two when the day and month
 * could be either way round (03/04/2008). Only a year in the past counts, so "5 March" is none.
 */
export function readBirthDate(text: string, today: string): string[] {
  const now = Number(today.slice(0, 4));
  const found: (string | null)[] = [];
  const iso = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(text);
  const numeric = /\b(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})\b/.exec(text);
  if (iso !== null) found.push(valid(Number(iso[1]), Number(iso[2]), Number(iso[3])));
  else if (numeric !== null) {
    const [a, b, typed] = [Number(numeric[1]), Number(numeric[2]), Number(numeric[3])];
    // "90" is 1990 and "05" is 2005: the latest year that has been.
    const y = typed >= 100 ? typed : typed + (typed <= now % 100 ? 2000 : 1900);
    found.push(valid(y, b, a), valid(y, a, b));
  } else if (/\b\d{4}\b/.test(text)) found.push(spokenDate(text, today));
  return [...new Set(found)].filter(
    (d): d is string => d !== null && d < today && Number(d.slice(0, 4)) > now - 120,
  );
}
