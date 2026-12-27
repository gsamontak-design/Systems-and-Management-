import { SamError } from '../errors.js';
import { escapeHtml } from '../channels/templates.js';
import type { Ctx } from '../crm/context.js';
import { sha256 } from '../security/secrets.js';
import { getRelayConnection } from '../relay/relay.js';
import { sealForLink } from '../service/portal.js';
import { hasChoices } from './choices.js';
import { addDays, businessToday } from './documents.js';
import { formatMoney } from './money.js';
import { productPicture } from './products.js';
import { listQuotes, quoteLabel, quoteLink, type Quote } from './quotes.js';

/**
 * The online page of a quote, where the customer may pick what to include. The relay shows it from an
 * encrypted copy that only the quote's link opens. Whatever comes back is only a wish: SAM works
 * the total out again from its own lines before it accepts anything (see decideQuote).
 *
 * From here to choicesHtml has a twin in packages/relay/src/quoteChoices.ts, which can't import
 * this; a test there checks that both make the same page.
 */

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

/** Pictures one page may carry; the relay takes 200,000 characters a page once it is sealed. */
const PAGE_PICTURES = 120_000;

/** What the customer reads: every line, with the pictures of the products on it. */
export function quotePageOf(ctx: Ctx, q: Quote, room = { left: PAGE_PICTURES }): QuotePage {
  const pictures = new Map(q.lines.map((l) => [l.productId, productPicture(ctx, l.productId)]));
  const pictureOf = (productId: string | null) => {
    const picture = pictures.get(productId) ?? null;
    if (picture === null || picture.length > room.left) return {};
    room.left -= picture.length;
    return { picture };
  };
  return {
    label: `${quoteLabel(q)}: ${q.title}`,
    currency: q.currency,
    lines: q.lines.map((l) => ({
      id: l.id,
      name: l.name,
      description: l.description,
      ...pictureOf(l.productId),
      quantity: l.quantity,
      cents: l.netCents + l.taxCents,
      optional: l.optional === true,
      picked: l.picked !== false,
      choice: l.choice ?? null,
    })),
  };
}

/** Must match QUOTE_INFO in packages/relay/src/crypto.ts. */
export const QUOTE_INFO = 'sam-quote-v1';

/** All pages go in one request of at most 3 MB; past this the oldest go without pictures. */
const ALL_PICTURES = 1_500_000;

/** Sends the page of every waiting quote to the relay, replacing what was there. */
export async function publishQuotePages(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ quotes: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const waiting = listQuotes(ctx, { status: 'sent' }).slice(0, 2000);
  let left = ALL_PICTURES;
  const entries = waiting.flatMap((q) => {
    const token = quoteLink(ctx, q)?.split('/q/')[1];
    if (token === undefined) return [];
    const room = { left: Math.min(left, PAGE_PICTURES) };
    left -= room.left;
    const page = quotePageOf(ctx, q, room);
    left += room.left;
    const until = q.validUntil ?? addDays(businessToday(ctx), 365);
    return [
      {
        id: sha256(token),
        expiresAt: `${addDays(until, 2)}T00:00:00.000Z`,
        ...sealForLink(token, QUOTE_INFO, page),
      },
    ];
  });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/quotes`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  });
  // An older relay only misses the lines on the page: an answer still comes back from it.
  if (res.status === 404 && !waiting.some((q) => hasChoices(q.lines))) return { quotes: 0 };
  if (!res.ok) {
    throw new SamError(
      'CONFLICT',
      res.status === 404
        ? 'Your website relay is too old to show quotes with choices. Update the relay.'
        : `The relay did not take the quotes: ${String(res.status)}`,
    );
  }
  return { quotes: entries.length };
}
