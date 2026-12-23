const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NUMBERS = [
  'a',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
];

const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The date (YYYY-MM-DD) that words such as "tomorrow", "by next Friday", "in two weeks" or
 * "3 January" mean on `today`, or null when they name no day. "Friday" is the first one to
 * come, "next Friday" the one in the week after this. A day and month that is past is next year's.
 */
export function spokenDate(words: string, today: string): string | null {
  const w = words.toLowerCase();
  const now = new Date(`${today}T00:00:00Z`);
  const plus = (days: number) => iso(new Date(now.getTime() + days * 86_400_000));
  const full = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(w)?.[0];
  if (full !== undefined) return Number.isNaN(Date.parse(full)) ? null : full;

  const month = `(${MONTHS.join('|')})[a-z]*`;
  const named =
    new RegExp(
      `\\b(?<d>\\d{1,2})(?:st|nd|rd|th)?(?: of)? (?<m>${month})\\b(?:,? (?<y>\\d{4}))?`,
    ).exec(w) ??
    new RegExp(
      `\\b(?<m>${month}) (?:the )?(?<d>\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? (?<y>\\d{4}))?`,
    ).exec(w);
  if (named?.groups !== undefined) {
    const { d = '', m = '', y } = named.groups;
    const on = (year: number) => new Date(Date.UTC(year, MONTHS.indexOf(m.slice(0, 3)), Number(d)));
    const date = on(y === undefined ? now.getUTCFullYear() : Number(y));
    if (date.getUTCDate() !== Number(d)) return null;
    return iso(y === undefined && iso(date) < today ? on(now.getUTCFullYear() + 1) : date);
  }

  const count = /\bin (?:about )?(\d{1,3}|[a-z]+)( couple of)? (day|week|month)s?\b/.exec(w);
  if (count !== null) {
    const [, n = '', couple, unit] = count;
    const many = couple !== undefined ? 2 : /\d/.test(n) ? Number(n) : NUMBERS.indexOf(n) || 1;
    if (many < 0) return null;
    if (unit === 'month') {
      const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + many + 1, 0));
      const same = Math.min(now.getUTCDate(), last.getUTCDate());
      return iso(new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), same)));
    }
    return plus(unit === 'week' ? many * 7 : many);
  }

  if (/\bday after tomorrow\b/.test(w)) return plus(2);
  if (/\btomorrow\b/.test(w)) return plus(1);
  if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/.test(w)) return today;

  const fromMonday = (now.getUTCDay() + 6) % 7;
  const weekday = new RegExp(`\\b(${DAYS.join('|')})\\b`).exec(w)?.[1];
  if (weekday !== undefined) {
    const wanted = DAYS.indexOf(weekday);
    if (/\bnext\b/.test(w)) return plus(7 - fromMonday + ((wanted + 6) % 7));
    return plus((wanted - now.getUTCDay() + 7) % 7 || 7);
  }
  if (/\bend of (?:the |this )?week\b/.test(w)) return plus(Math.max(4 - fromMonday, 0));
  if (/\bnext week\b/.test(w)) return plus(7 - fromMonday);
  if (/\bend of (?:the |this )?month\b/.test(w)) {
    return iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)));
  }
  return null;
}
