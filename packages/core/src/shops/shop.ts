import type { PublicFetchDeps } from '../security/publicFetch.js';
import { toCents } from '../revenue/money.js';

/** What every shop's answers are turned into before anything is saved. */
export interface ShopPerson {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  /** What the shop itself says about marketing emails; null when it does not say. */
  marketing: { agreed: boolean; at: string | null } | null;
}

export interface ShopItem {
  name: string;
  quantity: number;
}

export interface ShopOrderIn {
  externalId: string;
  /** As the shop writes it, such as "#1001". */
  number: string;
  person: ShopPerson | null;
  currency: string;
  totalCents: number;
  /** Money the shop really got, and what it sent back. */
  paidCents: number;
  refundedCents: number;
  cancelled: boolean;
  items: ShopItem[];
  orderedAt: string;
  paidAt: string | null;
}

export interface ShopProductIn {
  externalId: string;
  name: string;
  sku: string | null;
  priceCents: number;
}

export interface ShopBasketIn {
  externalId: string;
  person: ShopPerson;
  currency: string;
  totalCents: number;
  items: ShopItem[];
  /** Where the customer finds the basket again. */
  url: string;
  leftAt: string;
  bought: boolean;
}

export interface ShopDeps extends PublicFetchDeps {
  /** Waits before asking again when a shop is busy (tests don't really wait). */
  wait?: (ms: number) => Promise<void>;
}

/** One connected shop, opened with its keys. Each list comes page by page. */
export interface OpenShop {
  /** The shop's own name and the currency it sells in. Fails when the keys are wrong. */
  about: () => Promise<{ name: string; currency: string }>;
  /** Everything changed since then; null is everything there is. */
  people: (since: string | null) => AsyncGenerator<ShopPerson[]>;
  products: (since: string | null) => AsyncGenerator<ShopProductIn[]>;
  orders: (since: string | null) => AsyncGenerator<ShopOrderIn[]>;
  /** Left out when the shop does not tell about baskets left behind. */
  baskets?: (since: string) => AsyncGenerator<ShopBasketIn[]>;
}

/** An amount as shops write it ("12.50"), in cents. Refunds come as "-12.50" from some. */
export function shopCents(amount: unknown): number {
  const n = Math.abs(Number(amount));
  return Number.isFinite(n) ? toCents(Math.round(n * 100) / 100) : 0;
}

export const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

export const SHOP_TIMEOUT_MS = 30_000;
