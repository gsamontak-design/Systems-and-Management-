import { z } from 'zod';
import { emailBlocker, sendEmail, type EmailTransport } from '../channels/email.js';
import { createTemplate, getTemplate } from '../channels/templates.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import { RetryLater } from '../workflows/actions.js';
import type { ShopItem } from './shop.js';
import { BASKET_DAYS, shopRow } from './shops.js';

/**
 * One friendly email about a basket left behind. It is marketing, so it goes only to people who
 * agreed to that, once for each basket and at most once a week for each person, and never after
 * they bought. The owner writes the text like any other email; what was in the basket and the
 * way back to it are put under it.
 */
const START = {
  subject: 'Did you forget something?',
  body: 'Hi {{firstName | there}},\n\nYou left something in your basket at {{business.name}}. It is still there if you want it:',
};
const HOUR = 3_600_000;

const settingsInput = z
  .object({ on: z.boolean(), hours: z.number().int().min(1).max(72) })
  .strict();

/** Switches the email on or off. The first time, it makes the email for the owner to change. */
export function setBasketEmail(
  ctx: Ctx,
  shopId: string,
  input: z.input<typeof settingsInput>,
): { templateId: string | null } {
  const v = parseInput(settingsInput, input, 'basket email');
  const shop = shopRow(ctx, shopId);
  if (shop.kind !== 'shopify') {
    throw new SamError('CONFLICT', 'This shop does not tell SAM about baskets left behind');
  }
  return ctx.db.transaction(() => {
    const templateId = v.on ? (shop.basket_template_id ?? emailFor(ctx, shop.name)) : null;
    ctx.db
      .prepare('UPDATE shops SET basket_template_id = ?, basket_hours = ? WHERE id = ?')
      .run(templateId, v.hours, shop.id);
    audit(ctx, {
      action: 'shop.basket_email',
      summary: `${v.on ? 'Switched on' : 'Switched off'} the email about baskets left behind at “${shop.name}”`,
    });
    return { templateId };
  })();
}

/** The email made earlier, when it is still there, else a new one. */
function emailFor(ctx: Ctx, shop: string): string {
  const name = `Basket left behind (${shop})`.slice(0, 100);
  const made = ctx.db
    .prepare("SELECT id FROM email_templates WHERE name = ? AND kind = 'marketing'")
    .get(name) as { id: string } | undefined;
  return made?.id ?? createTemplate(ctx, { name, kind: 'marketing', ...START }).id;
}

/** Names from the shop are plain words: nothing in them may turn into a link or a layout. */
const plain = (text: string) =>
  text
    .replace(/[[\]{}()*<>|:%\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const extraFor = (items: ShopItem[], url: string) =>
  [
    items
      .map((i) => `- ${plain(i.name)}${i.quantity === 1 ? '' : ` × ${String(i.quantity)}`}`)
      .join('\n'),
    `>> [Back to your basket](${new URL(url).href.replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))})`,
  ].join('\n\n');

interface Due {
  id: string;
  contact_id: string;
  items: string;
  url: string;
  template: string;
}

/**
 * Sends the emails that are due. Only for the shops named: those just looked at, so someone
 * who bought a minute ago is known about.
 */
export async function sendBasketEmails(
  ctx: Ctx,
  transport: EmailTransport,
  shopIds: readonly string[],
): Promise<{ sent: number }> {
  let sent = 0;
  const now = ctx.now().getTime();
  const due = ctx.db
    .prepare(
      `SELECT b.id, b.contact_id, b.items, b.url, s.basket_template_id AS template
       FROM shop_baskets b JOIN shops s ON s.id = b.shop_id
       WHERE s.id IN (SELECT value FROM json_each(@shops)) AND s.basket_template_id IS NOT NULL
         AND b.bought = 0 AND b.emailed_at IS NULL AND b.left_at >= @oldest
         AND b.left_at <= strftime('%Y-%m-%dT%H:%M:%fZ', @now, '-' || s.basket_hours || ' hours')
         AND NOT EXISTS (SELECT 1 FROM shop_orders o
           WHERE o.contact_id = b.contact_id AND o.ordered_at >= b.left_at AND o.cancelled = 0)
         AND NOT EXISTS (SELECT 1 FROM shop_baskets x
           WHERE x.contact_id = b.contact_id AND x.emailed_at > @weekAgo)
       ORDER BY b.left_at DESC`,
    )
    .all({
      shops: JSON.stringify(shopIds),
      now: timestamp(ctx),
      oldest: new Date(now - BASKET_DAYS * 24 * HOUR).toISOString(),
      weekAgo: new Date(now - 7 * 24 * HOUR).toISOString(),
    }) as Due[];
  const seen = new Set<string>();
  for (const b of due) {
    // Someone with two baskets hears about the newest one.
    if (seen.has(b.contact_id)) continue;
    seen.add(b.contact_id);
    if (emailBlocker(ctx, b.contact_id, getTemplate(ctx, b.template)) !== null) continue;
    try {
      const message = await sendEmail(ctx, transport, {
        contactId: b.contact_id,
        templateId: b.template,
        idempotencyKey: `basket:${b.id}`,
        addBelow: extraFor(JSON.parse(b.items) as ShopItem[], b.url),
      });
      if (message.status !== 'sent') continue;
      ctx.db
        .prepare('UPDATE shop_baskets SET emailed_at = ? WHERE id = ?')
        .run(timestamp(ctx), b.id);
      sent += 1;
    } catch (error) {
      // Over the limit for this hour, or waiting for an admin's yes: later.
      if (error instanceof RetryLater) break;
      throw error;
    }
  }
  return { sent };
}

export interface BasketCounts {
  /** Left behind in the last days, and not bought. */
  open: number;
  /** Of those, how many may not be emailed. */
  mayNot: number;
  emailed: number;
}

export function basketCounts(ctx: Ctx, shopId: string): BasketCounts {
  shopRow(ctx, shopId);
  const since = new Date(ctx.now().getTime() - BASKET_DAYS * 24 * HOUR).toISOString();
  const people = ctx.db
    .prepare(
      `SELECT DISTINCT b.contact_id FROM shop_baskets b WHERE b.shop_id = ? AND b.bought = 0 AND b.left_at >= ?
         AND NOT EXISTS (SELECT 1 FROM shop_orders o WHERE o.contact_id = b.contact_id
           AND o.ordered_at >= b.left_at AND o.cancelled = 0)`,
    )
    .pluck()
    .all(shopId, since) as string[];
  return {
    open: people.length,
    mayNot: people.filter(
      (id) => emailBlocker(ctx, id, { kind: 'marketing', topic: null }) !== null,
    ).length,
    emailed: ctx.db
      .prepare('SELECT count(*) FROM shop_baskets WHERE shop_id = ? AND emailed_at IS NOT NULL')
      .pluck()
      .get(shopId) as number,
  };
}
