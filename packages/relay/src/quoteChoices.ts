import { escapeHtml } from './html.js';

/** The twin of formatMoney in packages/core/src/revenue/money.ts. */
const SYMBOLS: Record<string, string> = {
  USD: '$',
  GBP: '£',
  EUR: '€',
  AUD: 'A$',
  CAD: 'C$',
  NZD: 'NZ$',
  INR: '₹',
  JPY: '¥',
};
export function formatMoney(cents: number, currency: string): string {
  const whole = Math.floor(cents / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const number = `${whole}.${String(cents % 100).padStart(2, '0')}`;
  const symbol = SYMBOLS[currency];
  return symbol === undefined ? `${number} ${currency}` : `${symbol}${number}`;
}

// The rest is the twin of packages/core/src/revenue/quotePages.ts, up to choicesHtml.
/** What the customer sees of a quote. Amounts are whole cents, tax included. */
export interface QuotePage {
  label: string;
  currency: string;
  lines: {
    id: string;
    name: string;
    description: string | null;
    /** A small picture of it, as a data address. */
    picture?: string;
    quantity: number;
    cents: number;
    optional: boolean;
    picked: boolean;
    choice: string | null;
  }[];
}

const groupsOf = (page: QuotePage) => [
  ...new Set(page.lines.flatMap((l) => (l.choice === null ? [] : [l.choice]))),
];

/** The optional lines ticked on the page; without a form, those picked to begin with. */
export function pickedIds(page: QuotePage, fields: Record<string, string> | null): string[] {
  const optional = page.lines.filter((l) => l.optional);
  if (fields === null) return optional.filter((l) => l.picked).map((l) => l.id);
  const extras = (fields['pick[]'] ?? '').split('\n');
  const groups = groupsOf(page).map((g, i) => {
    const mine = optional.filter((l) => l.choice === g);
    return (mine.find((l) => l.id === fields[`g${String(i)}`]) ?? mine.find((l) => l.picked))?.id;
  });
  return optional
    .filter((l) => (l.choice === null ? extras.includes(l.id) : groups.includes(l.id)))
    .map((l) => l.id);
}

export const pickedCents = (page: QuotePage, picks: string[]): number =>
  page.lines.reduce((n, l) => n + (!l.optional || picks.includes(l.id) ? l.cents : 0), 0);

/** The lines, the choices and the total, to go inside the answer form. It works without scripts. */
export function choicesHtml(page: QuotePage, picks: string[]): string {
  const words = (l: QuotePage['lines'][number]) =>
    (l.picture === undefined
      ? ''
      : `<img src="${escapeHtml(l.picture)}" alt="" style="display:block;max-width:100%;max-height:180px;border-radius:8px;margin:.4em 0">`) +
    `${l.quantity === 1 ? '' : `${String(l.quantity)} x `}${escapeHtml(l.name)}: ` +
    escapeHtml(formatMoney(l.cents, page.currency)) +
    (l.description === null
      ? ''
      : `<br><small style="color:#555">${escapeHtml(l.description)}</small>`);
  const box = (l: QuotePage['lines'][number], type: string, name: string) =>
    `<p style="margin:.4em 0"><label><input type="${type}" name="${name}" value="${escapeHtml(l.id)}"` +
    `${picks.includes(l.id) ? ' checked' : ''}> ${words(l)}</label></p>`;
  const set = (title: string, inner: string) =>
    `<fieldset style="border:1px solid #ccc;border-radius:8px;margin:1em 0"><legend>${escapeHtml(title)}</legend>${inner}</fieldset>`;
  const fixed = page.lines.filter((l) => !l.optional);
  const extras = page.lines.filter((l) => l.optional && l.choice === null);
  const cents = pickedCents(page, picks);
  return (
    (fixed.length === 0
      ? ''
      : `<p>Included:</p><ul>${fixed.map((l) => `<li>${words(l)}</li>`).join('')}</ul>`) +
    groupsOf(page)
      .map((g, i) =>
        set(
          `${g} (choose one)`,
          page.lines
            .filter((l) => l.choice === g)
            .map((l) => box(l, 'radio', `g${String(i)}`))
            .join(''),
        ),
      )
      .join('') +
    (extras.length === 0
      ? ''
      : set(
          'Extras (only if you want them)',
          extras.map((l) => box(l, 'checkbox', 'pick[]')).join(''),
        )) +
    `<p><strong>Total: ${escapeHtml(formatMoney(cents, page.currency))}</strong>, tax included` +
    (page.lines.some((l) => l.optional)
      ? ' <button type="submit" name="decision" value="update" formnovalidate style="background:#fff;color:#222;border:1px solid #222">Update total</button>'
      : '') +
    `</p>` +
    `<input type="hidden" name="shown" value="${String(cents)}">`
  );
}
