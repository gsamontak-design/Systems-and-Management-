import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import {
  isErasedAddress,
  getSubscription,
  subscribe,
  unsubscribe,
  suppressionReason,
} from '../channels/consent.js';
import { createContact, findContactByEmail, updateContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { currencyInput } from '../revenue/money.js';
import { createProduct, getProduct, productByCode, updateProduct } from '../revenue/products.js';
import { readSecret, saveSecret, secretMayReturn } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import { etsyOrders } from './etsyFile.js';
import { openShopify, shopifyKeys } from './shopify.js';
import type {
  OpenShop,
  ShopBasketIn,
  ShopDeps,
  ShopItem,
  ShopOrderIn,
  ShopPerson,
  ShopProductIn,
} from './shop.js';
import { openWooCommerce, wooKeys } from './woocommerce.js';

/**
 * The business's online shops. Orders, customers and products come in; nothing is ever changed
 * in the shop. A shop order is no invoice of SAM's: the shop already gave a receipt, so it is
 * kept apart, once per shop and order number, with what was paid and what went back. Reports
 * add that money to what came in through invoices.
 */
export const SHOP_KINDS = ['shopify', 'woocommerce', 'etsy'] as const;
export type ShopKind = (typeof SHOP_KINDS)[number];
const NAMES: Record<ShopKind, string> = {
  shopify: 'Shopify',
  woocommerce: 'WooCommerce',
  etsy: 'Etsy',
};

export interface Shop {
  id: string;
  kind: ShopKind;
  name: string;
  address: string;
  /** False once disconnected: what came in stays. Etsy has files instead. */
  connected: boolean;
  /** Whether everything came in at least once. */
  complete: boolean;
  checkedAt: string | null;
  problem: string | null;
  orders: number;
  /** Whether the shop tells about baskets left behind. */
  tellsBaskets: boolean;
  /** The email about them; null is off. */
  basketTemplateId: string | null;
  basketHours: number;
}

export interface ShopRow {
  id: string;
  kind: ShopKind;
  name: string;
  address: string;
  synced_to: string | null;
  checked_at: string | null;
  problem: string | null;
  basket_template_id: string | null;
  basket_hours: number;
  created_at: string;
}

const secretName = (r: Pick<ShopRow, 'kind' | 'id'>) => `app:${r.kind}:${r.id}`;
const connected = (ctx: Ctx, r: ShopRow) => readSecret(ctx, secretName(r)) !== null;

export function shopRow(ctx: Ctx, id: string): ShopRow {
  const r = ctx.db.prepare('SELECT * FROM shops WHERE id = ?').get(id) as ShopRow | undefined;
  if (r === undefined) throw notFound('Shop', id);
  return r;
}

const shopRows = (ctx: Ctx) =>
  ctx.db.prepare('SELECT * FROM shops ORDER BY created_at, id').all() as ShopRow[];

export function listShops(ctx: Ctx): Shop[] {
  const count = ctx.db.prepare('SELECT count(*) FROM shop_orders WHERE shop_id = ?').pluck();
  return shopRows(ctx).map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    address: r.address,
    connected: connected(ctx, r),
    complete: r.synced_to !== null,
    checkedAt: r.checked_at,
    problem:
      !connected(ctx, r) && secretMayReturn(ctx, secretName(r))
        ? 'SAM can’t open this shop’s keys on this computer now.'
        : r.problem,
    orders: count.get(r.id) as number,
    tellsBaskets: r.kind === 'shopify',
    basketTemplateId: r.basket_template_id,
    basketHours: r.basket_hours,
  }));
}

/** Whether there is a shop to look at in the background. */
export const hasShops = (ctx: Ctx): boolean => shopRows(ctx).some((r) => connected(ctx, r));

function open(ctx: Ctx, r: ShopRow, deps: ShopDeps): OpenShop {
  const saved = readSecret(ctx, secretName(r));
  if (saved === null) throw new SamError('CONFLICT', `Connect ${r.name} again first`);
  const keys = JSON.parse(saved) as never;
  return r.kind === 'shopify' ? openShopify(keys, deps) : openWooCommerce(keys, deps);
}

const kindInput = z.enum(['shopify', 'woocommerce']);

function saveRow(ctx: Ctx, kind: ShopKind, name: string, address: string): ShopRow {
  ctx.db
    .prepare(
      `INSERT INTO shops (id, kind, name, address, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET name = excluded.name, problem = NULL`,
    )
    .run(ctx.newId(), kind, name.slice(0, 200), address, timestamp(ctx));
  return ctx.db.prepare('SELECT * FROM shops WHERE address = ?').get(address) as ShopRow;
}

/** Tries the keys, and keeps them only when the shop accepts them. */
export async function connectShop(
  ctx: Ctx,
  kindAsked: string,
  input: unknown,
  deps: ShopDeps = {},
): Promise<Shop> {
  const kind = parseInput(kindInput, kindAsked, 'shop');
  const keys =
    kind === 'shopify'
      ? parseInput(shopifyKeys, input, 'Shopify details')
      : parseInput(wooKeys, input, 'WooCommerce details');
  const shop = 'key' in keys ? openWooCommerce(keys, deps) : openShopify(keys, deps);
  const { name } = await shop.about();
  const id = ctx.db.transaction(() => {
    const r = saveRow(ctx, kind, name, keys.address);
    saveSecret(ctx, secretName(r), JSON.stringify(keys));
    audit(ctx, {
      action: 'shop.connected',
      summary: `Connected the ${NAMES[kind]} shop “${name}”`,
    });
    return r.id;
  })();
  return getShop(ctx, id);
}

function getShop(ctx: Ctx, id: string): Shop {
  const { id: known } = shopRow(ctx, id);
  const shop = listShops(ctx).find((s) => s.id === known);
  /* v8 ignore next -- the row was just read */
  if (shop === undefined) throw notFound('Shop', id);
  return shop;
}

/** Forgets the keys. What came in stays, and connecting the same shop goes on from there. */
export function disconnectShop(ctx: Ctx, id: string): Shop {
  const r = shopRow(ctx, id);
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(secretName(r));
  ctx.db.prepare('UPDATE shops SET problem = NULL, basket_template_id = NULL WHERE id = ?').run(id);
  audit(ctx, { action: 'shop.disconnected', summary: `Disconnected the shop “${r.name}”` });
  return getShop(ctx, id);
}

/** The shop's own word on marketing, never more than it says, and never over a "no" SAM has. */
function followConsent(ctx: Ctx, shop: ShopRow, contactId: string, email: string, p: ShopPerson) {
  if (p.marketing === null) return;
  const now = getSubscription(ctx, contactId, 'email');
  const source = `${NAMES[shop.kind]} shop ${shop.name}`.slice(0, 200);
  if (p.marketing.agreed) {
    if (now === null && suppressionReason(ctx, 'email', email) === null) {
      subscribe(ctx, contactId, { channel: 'email', basis: 'consent', source });
    }
    return;
  }
  // A yes given to the business after they left the shop's list still counts.
  const later =
    now?.status === 'subscribed' &&
    now.source !== source &&
    (p.marketing.at === null || Date.parse(now.updatedAt) > Date.parse(p.marketing.at));
  if (now?.status !== 'unsubscribed' && !later) unsubscribe(ctx, contactId, 'email', source);
}

/** The contact this customer is, added when new. Null without an address, or once erased. */
function savePerson(ctx: Ctx, shop: ShopRow, p: ShopPerson, bought: boolean): string | null {
  const email = p.email === null ? null : normalizeEmail(p.email);
  if (email === null) return null;
  const known = findContactByEmail(ctx, email);
  if (known === null && isErasedAddress(ctx, 'email', email)) return null;
  // Shops keep phone numbers as people typed them: one SAM can't read is left out.
  const phone = p.phone === null ? null : normalizePhone(p.phone);
  let id: string;
  if (known === null) {
    id = createContact(
      ctx,
      {
        email,
        firstName: p.firstName,
        lastName: p.lastName,
        phone,
        source: NAMES[shop.kind],
        lifecycleStage: bought ? 'customer' : 'lead',
      },
      { arrival: true },
    ).id;
  } else {
    id = known.id;
    const patch = {
      ...(known.firstName === null && p.firstName !== null ? { firstName: p.firstName } : {}),
      ...(known.lastName === null && p.lastName !== null ? { lastName: p.lastName } : {}),
      ...(known.phone === null && phone !== null ? { phone } : {}),
      ...(bought && !['customer', 'evangelist'].includes(known.lifecycleStage)
        ? { lifecycleStage: 'customer' as const }
        : {}),
    };
    if (Object.keys(patch).length > 0) updateContact({ ...ctx, importing: true }, id, patch);
  }
  followConsent(ctx, shop, id, email, p);
  return id;
}

const isCurrency = (c: string) => currencyInput.safeParse(c).success;
const isoOf = (at: string) => new Date(at).toISOString();
const itemsJson = (items: ShopItem[]) =>
  JSON.stringify(
    items.slice(0, 50).map((i) => ({ name: i.name.slice(0, 200), quantity: i.quantity })),
  );

/** Saves one order, or what changed about it. The same order never counts twice. */
function saveOrder(ctx: Ctx, shop: ShopRow, o: ShopOrderIn): void {
  if (!isCurrency(o.currency) || Number.isNaN(Date.parse(o.orderedAt))) return;
  const before = ctx.db
    .prepare(
      'SELECT id, contact_id, refunded_cents FROM shop_orders WHERE shop_id = ? AND external_id = ?',
    )
    .get(shop.id, o.externalId) as
    { id: string; contact_id: string | null; refunded_cents: number } | undefined;
  const contactId =
    (o.person === null ? null : savePerson(ctx, shop, o.person, o.paidCents > 0)) ??
    before?.contact_id ??
    null;
  const orderedAt = isoOf(o.orderedAt);
  ctx.db
    .prepare(
      `INSERT INTO shop_orders (id, shop_id, external_id, number, contact_id, currency, total_cents,
         paid_cents, refunded_cents, cancelled, items, ordered_at, paid_at)
       VALUES (@id, @shop, @externalId, @number, @contactId, @currency, @total, @paid, @refunded,
         @cancelled, @items, @orderedAt, @paidAt)
       ON CONFLICT(shop_id, external_id) DO UPDATE SET contact_id = excluded.contact_id,
         total_cents = excluded.total_cents, paid_cents = excluded.paid_cents,
         refunded_cents = excluded.refunded_cents, cancelled = excluded.cancelled,
         items = excluded.items, paid_at = excluded.paid_at`,
    )
    .run({
      id: before?.id ?? ctx.newId(),
      shop: shop.id,
      externalId: o.externalId,
      number: o.number.slice(0, 60),
      contactId,
      currency: o.currency.toUpperCase(),
      total: o.totalCents,
      paid: o.paidCents,
      refunded: Math.min(o.refundedCents, o.paidCents),
      cancelled: o.cancelled ? 1 : 0,
      items: itemsJson(o.items),
      orderedAt,
      paidAt: o.paidCents === 0 ? null : o.paidAt === null ? orderedAt : isoOf(o.paidAt),
    });
  // Automations hear about what happens from now on, not about the shop's past.
  if (contactId === null || orderedAt < shop.created_at) return;
  const about = { number: o.number, shop: shop.name, currency: o.currency.toUpperCase() };
  const key = `shop:${shop.id}:${o.externalId}`.slice(0, 180);
  recordEvent(ctx, {
    type: 'shop.order_placed',
    contactId,
    source: 'system',
    ...(Date.parse(orderedAt) > ctx.now().getTime() ? {} : { occurredAt: orderedAt }),
    properties: {
      ...about,
      total: o.totalCents / 100,
      items: o.items.map((i) => i.name).slice(0, 50),
    },
    idempotencyKey: `${key}:placed`,
  });
  if (o.refundedCents > (before?.refunded_cents ?? 0)) {
    recordEvent(ctx, {
      type: 'shop.order_refunded',
      contactId,
      source: 'system',
      properties: { ...about, amount: (o.refundedCents - (before?.refunded_cents ?? 0)) / 100 },
      idempotencyKey: `${key}:refunded:${String(o.refundedCents)}`,
    });
  }
}

/** A product already in SAM with the same code is linked and stays as it is. */
function saveProduct(ctx: Ctx, shop: ShopRow, p: ShopProductIn, currency: string): void {
  const link = ctx.db
    .prepare(
      'SELECT product_id, made_here FROM shop_products WHERE shop_id = ? AND external_id = ?',
    )
    .get(shop.id, p.externalId) as { product_id: string; made_here: number } | undefined;
  const name = p.name.slice(0, 200);
  const unitPrice = p.priceCents / 100;
  if (link !== undefined) {
    if (link.made_here === 0) return;
    const now = getProduct(ctx, link.product_id);
    if (now.name !== name || now.unitPriceCents !== p.priceCents) {
      updateProduct(ctx, now.id, { name, unitPrice });
    }
    return;
  }
  const sku = p.sku !== null && p.sku.length <= 64 ? p.sku : null;
  const same = sku === null ? null : productByCode(ctx, sku);
  const product = same ?? createProduct(ctx, { name, sku, unitPrice, currency });
  ctx.db
    .prepare(
      'INSERT INTO shop_products (shop_id, external_id, product_id, made_here) VALUES (?, ?, ?, ?)',
    )
    .run(shop.id, p.externalId, product.id, same === null ? 1 : 0);
}

function saveBasket(ctx: Ctx, shop: ShopRow, b: ShopBasketIn): void {
  if (!isCurrency(b.currency) || Number.isNaN(Date.parse(b.leftAt))) return;
  const known = ctx.db
    .prepare('SELECT id FROM shop_baskets WHERE shop_id = ? AND external_id = ?')
    .get(shop.id, b.externalId) as { id: string } | undefined;
  if (known !== undefined) {
    ctx.db
      .prepare(
        'UPDATE shop_baskets SET items = ?, total_cents = ?, url = ?, bought = ? WHERE id = ?',
      )
      .run(itemsJson(b.items), b.totalCents, b.url, b.bought ? 1 : 0, known.id);
    return;
  }
  const contactId = b.bought ? null : savePerson(ctx, shop, b.person, false);
  if (contactId === null) return;
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO shop_baskets (id, shop_id, external_id, contact_id, currency, total_cents, items, url, left_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      shop.id,
      b.externalId,
      contactId,
      b.currency.toUpperCase(),
      b.totalCents,
      itemsJson(b.items),
      b.url,
      isoOf(b.leftAt),
    );
  recordEvent(ctx, {
    type: 'shop.basket_left',
    contactId,
    source: 'system',
    properties: {
      shop: shop.name,
      total: b.totalCents / 100,
      currency: b.currency.toUpperCase(),
      items: b.items.map((i) => i.name).slice(0, 50),
      link: b.url.slice(0, 2000),
    },
  });
}

const DAY = 86_400_000;
/** Baskets older than this are left alone. */
export const BASKET_DAYS = 3;
/** Looked at again, so a change made while the last look was running is not missed. */
const OVERLAP = 10 * 60_000;
const busy = new Set<string>();

/** Brings in everything that changed in one shop. Stopping halfway loses and doubles nothing. */
export async function syncShop(ctx: Ctx, id: string, deps: ShopDeps = {}): Promise<Shop> {
  const r = shopRow(ctx, id);
  if (busy.has(id)) throw new SamError('CONFLICT', `SAM is already looking at ${r.name}`);
  busy.add(id);
  const started = ctx.now().getTime();
  const left: string[] = [];
  const each = async <T>(pages: AsyncGenerator<T[]>, save: (one: T) => void) => {
    for await (const page of pages) {
      ctx.db.transaction(() => {
        for (const one of page) {
          try {
            ctx.db.transaction(save)(one);
          } catch (error) {
            // One customer that breaks a rule of the business must not hold up all the others.
            if (!isSamError(error)) throw error;
            left.push(error.message);
          }
        }
      })();
    }
  };
  try {
    const shop = open(ctx, r, deps);
    const { currency } = await shop.about();
    await each(shop.people(r.synced_to), (p) => savePerson(ctx, r, p, false));
    if (isCurrency(currency)) {
      await each(shop.products(r.synced_to), (p) => {
        saveProduct(ctx, r, p, currency);
      });
    }
    // Baskets before orders: an order that comes in meanwhile still stops the email.
    if (shop.baskets !== undefined) {
      const from = Math.max(Date.parse(r.created_at), started - (BASKET_DAYS + 1) * DAY);
      await each(shop.baskets(new Date(from).toISOString()), (b) => {
        saveBasket(ctx, r, b);
      });
    }
    await each(shop.orders(r.synced_to), (o) => {
      saveOrder(ctx, r, o);
    });
    ctx.db
      .prepare('UPDATE shops SET synced_to = ?, checked_at = ?, problem = ? WHERE id = ?')
      .run(
        new Date(started - OVERLAP).toISOString(),
        timestamp(ctx),
        left[0] === undefined
          ? null
          : `${String(left.length)} could not be added. The first one: ${left[0]}`,
        id,
      );
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    ctx.db
      .prepare('UPDATE shops SET checked_at = ?, problem = ? WHERE id = ?')
      .run(timestamp(ctx), why, id);
    throw error;
  } finally {
    busy.delete(id);
  }
  return getShop(ctx, id);
}

/** Every connected shop in turn. One that fails doesn't hold up the others. */
export async function syncShops(
  ctx: Ctx,
  deps: ShopDeps = {},
): Promise<{ fresh: string[]; problems: string[] }> {
  const fresh: string[] = [];
  const problems: string[] = [];
  for (const r of shopRows(ctx).filter((s) => connected(ctx, s) && !busy.has(s.id))) {
    try {
      await syncShop(ctx, r.id, deps);
      fresh.push(r.id);
    } catch (error) {
      problems.push(`${r.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { fresh, problems };
}

/** Adds the orders in a file downloaded from Etsy. The same file again changes nothing. */
export function addEtsyFile(ctx: Ctx, csv: string): { added: number; changed: number } {
  const orders = etsyOrders(csv);
  return ctx.db.transaction(() => {
    const r = saveRow(ctx, 'etsy', 'Etsy', 'etsy');
    const count = ctx.db.prepare('SELECT count(*) FROM shop_orders WHERE shop_id = ?').pluck();
    const same = ctx.db
      .prepare(
        `SELECT count(*) FROM shop_orders WHERE shop_id = ? AND external_id = ? AND total_cents = ?
           AND refunded_cents = ?`,
      )
      .pluck();
    const before = count.get(r.id) as number;
    const asBefore = orders.filter(
      (o) => same.get(r.id, o.externalId, o.totalCents, o.refundedCents) === 1,
    ).length;
    for (const o of orders) saveOrder(ctx, r, o);
    const added = (count.get(r.id) as number) - before;
    const at = timestamp(ctx);
    ctx.db.prepare('UPDATE shops SET synced_to = ?, checked_at = ? WHERE id = ?').run(at, at, r.id);
    audit(ctx, { action: 'shop.file_added', summary: `Added ${String(added)} Etsy orders` });
    return { added, changed: orders.length - added - asBefore };
  })();
}

export interface ShopOrder {
  id: string;
  shop: string;
  number: string;
  contactId: string | null;
  contactName: string | null;
  currency: string;
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  cancelled: boolean;
  items: ShopItem[];
  orderedAt: string;
}

/** The newest shop orders, of one person when asked. */
export function listShopOrders(
  ctx: Ctx,
  options: { contactId?: string; limit?: number } = {},
): ShopOrder[] {
  const o = parseInput(
    z
      .object({
        contactId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    options,
    'shop orders',
  );
  const rows = ctx.db
    .prepare(
      `SELECT o.*, s.name AS shop,
         nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') AS person, c.email
       FROM shop_orders o JOIN shops s ON s.id = o.shop_id LEFT JOIN contacts c ON c.id = o.contact_id
       WHERE (@contact IS NULL OR o.contact_id = @contact) ORDER BY o.ordered_at DESC, o.id DESC LIMIT @limit`,
    )
    .all({ contact: o.contactId ?? null, limit: o.limit ?? 50 }) as {
    id: string;
    shop: string;
    number: string;
    contact_id: string | null;
    person: string | null;
    email: string | null;
    currency: string;
    total_cents: number;
    paid_cents: number;
    refunded_cents: number;
    cancelled: number;
    items: string;
    ordered_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    shop: r.shop,
    number: r.number,
    contactId: r.contact_id,
    contactName: r.person ?? r.email,
    currency: r.currency,
    totalCents: r.total_cents,
    paidCents: r.paid_cents,
    refundedCents: r.refunded_cents,
    cancelled: r.cancelled === 1,
    items: JSON.parse(r.items) as ShopItem[],
    orderedAt: r.ordered_at,
  }));
}
