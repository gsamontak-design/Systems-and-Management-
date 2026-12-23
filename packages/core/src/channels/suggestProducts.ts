import type { Ctx } from '../crm/context.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { customerPrice } from '../revenue/priceLists.js';
import { getProduct } from '../revenue/products.js';
import { getStock } from '../revenue/stock.js';

/**
 * Products to suggest to one person, from past orders: first what people who bought the same
 * things also bought, then what most people buy. Never something they already have, that is no
 * longer sold or out of stock, or that only one other customer bought (which would tell on
 * them). Plain counting on this computer; no AI is involved.
 */
export interface SuggestedProduct {
  productId: string;
  name: string;
  description: string | null;
  /** Their price, in the business's own currency; null when there is no exchange rate. */
  price: string | null;
  why: 'bought_together' | 'popular';
  /** How many other customers bought it. */
  customers: number;
}

const MIN_CUSTOMERS = 2;

/** Who bought what: issued invoices, and orders that weren't cancelled. */
const BOUGHT = `
  SELECT coalesce(i.contact_id, 'company ' || i.company_id) AS who, l.product_id AS product
    FROM line_items l JOIN invoices i ON i.id = l.invoice_id
    WHERE i.status IN ('open', 'paid') AND l.product_id IS NOT NULL
  UNION
  SELECT coalesce(o.contact_id, 'company ' || o.company_id), l.product_id
    FROM sales_order_lines l JOIN sales_orders o ON o.id = l.order_id
    WHERE o.cancelled_at IS NULL AND l.product_id IS NOT NULL`;

export function suggestedProducts(
  ctx: Ctx,
  contactId: string | null,
  limit = 3,
): SuggestedProduct[] {
  const rows = ctx.db
    .prepare(
      `WITH bought AS (${BOUGHT}),
         mine AS (SELECT product FROM bought WHERE who = @me),
         alike AS (SELECT DISTINCT who FROM bought WHERE who <> @me AND product IN mine)
       SELECT b.product AS id, count(*) AS n, sum(b.who IN alike) AS together
       FROM bought b JOIN products p ON p.id = b.product
       WHERE b.who IS NOT NULL AND b.who <> @me AND b.product NOT IN mine AND p.active = 1
       GROUP BY b.product HAVING n >= @min
       ORDER BY CASE WHEN together >= @min THEN together ELSE 0 END DESC, n DESC, p.name, p.id`,
    )
    .all({ me: contactId ?? '', min: MIN_CUSTOMERS }) as {
    id: string;
    n: number;
    together: number;
  }[];
  const currency = defaultCurrency(ctx);
  const out: SuggestedProduct[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    const stock = getStock(ctx, r.id);
    if (stock.tracked && stock.onHand <= 0) continue;
    const p = getProduct(ctx, r.id);
    const { unitPriceCents } = customerPrice(ctx, p, 1, currency, { contactId });
    const together = r.together >= MIN_CUSTOMERS;
    out.push({
      productId: p.id,
      name: p.name,
      description: p.description,
      price: unitPriceCents === null ? null : formatMoney(unitPriceCents, currency),
      why: together ? 'bought_together' : 'popular',
      customers: together ? r.together : r.n,
    });
  }
  return out;
}

/** The line in an email that stands for suggestions, with an optional button on each. */
const SUGGESTED = /^:: suggested ([1-6])(?: \[([^\]]+)\]\((https?:\/\/[^\s)]+)\))?$/m;

export const usesSuggestions = (body: string): boolean => SUGGESTED.test(body);

/** A product's own words, so they can't be read as the email's markup. */
const plain = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replaceAll('](', '] (')
    .replaceAll('**', '*')
    .replace(/^[-#>%:|!\s]+/, '')
    .trim();

/** Puts the products in place. With none to suggest, that part of the email is left out. */
export function expandSuggested(ctx: Ctx, body: string, contactId: string | null): string {
  if (!usesSuggestions(body)) return body;
  return body
    .split(/\n\s*\n/)
    .flatMap((block) => {
      const m = SUGGESTED.exec(block);
      if (m === null) return [block];
      const [, n, label, url] = m;
      const above = block.split('\n').filter((l) => l.startsWith('%'));
      return suggestedProducts(ctx, contactId, Number(n)).map((p) =>
        [
          ...above,
          ':: product',
          `### ${plain(p.name)}`,
          ...(p.description === null || plain(p.description) === ''
            ? []
            : [plain(p.description).slice(0, 200)]),
          ...(p.price === null ? [] : [`**${p.price}**`]),
          ...(label === undefined || url === undefined ? [] : [`>> [${label}](${url})`]),
        ].join('\n'),
      );
    })
    .join('\n\n');
}
