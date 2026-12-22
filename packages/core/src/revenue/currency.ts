import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import { currencyInput, defaultCurrency } from './money.js';

/**
 * Multiple currencies, Salesforce style. Every deal, product, quote and invoice keeps its own
 * currency; the business has one home currency (Settings). Dated exchange rates say how many
 * of a currency make one unit of the home currency, so reports can add everything up in one
 * currency, each record at the rate in effect on its own date (a deal won in March keeps
 * March's rate when today's rate moves).
 */

export interface ExchangeRate {
  currency: string;
  /** How many of `currency` make 1 of the home currency. */
  rate: number;
  /** The first day (YYYY-MM-DD) this rate applies. */
  day: string;
  source: 'manual' | 'fetched';
  updatedAt: string;
}

export interface CurrencySetup {
  home: string;
  /** The latest rate for each currency. */
  rates: ExchangeRate[];
  /** Currencies used by records that have no rate yet, so they can't be converted. */
  missing: string[];
  /** Whether SAM fetches new rates once a day. */
  autoUpdate: boolean;
}

interface RateRow {
  currency: string;
  rate: number;
  day: string;
  source: 'manual' | 'fetched';
  updated_at: string;
}

const fromRow = (r: RateRow): ExchangeRate => ({
  currency: r.currency,
  rate: r.rate,
  day: r.day,
  source: r.source,
  updatedAt: r.updated_at,
});

const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);
const AUTO_KEY = 'currency_auto_update';
const dayInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date like 2026-12-31');
const rateInput = z.number().positive().max(1e9);

/** A currency code checked again before it is written into SQL. */
function code(c: string): string {
  if (!/^[A-Z]{3}$/.test(c)) throw new SamError('VALIDATION', `Not a currency code: ${c}`);
  return c;
}

/**
 * SQL for the rate of currency `cur` (an SQL expression) on `day` (an SQL expression): the
 * latest rate starting on or before that day, else the earliest rate there is, so a rate added
 * today still converts older records. NULL when the currency has no rate.
 */
const rateSql = (cur: string, day: string) =>
  `(SELECT r.rate FROM exchange_rates r WHERE r.currency = ${cur}
    ORDER BY r.day <= ${day} DESC, CASE WHEN r.day <= ${day} THEN r.day END DESC, r.day LIMIT 1)`;

/**
 * SQL that turns `amount` in currency `cur` on `day` into currency `to` (all SQL expressions
 * except `to`). NULL when a rate is missing, so SUM and AVG skip it; see `missingRates`.
 */
export function convertedSql(ctx: Ctx, amount: string, cur: string, day: string, to?: string) {
  const home = code(defaultCurrency(ctx));
  const target = code(to ?? home);
  const inHome = `CASE WHEN ${cur} = '${home}' THEN ${amount} ELSE ${amount} / ${rateSql(cur, day)} END`;
  return target === home
    ? `(${inHome})`
    : `(CASE WHEN ${cur} = '${target}' THEN ${amount} ELSE (${inHome}) * ${rateSql(`'${target}'`, day)} END)`;
}

/** SQL for the day a deal (table alias `t`) converts on: its close date (dated rates). */
export const DEAL_DAY = (t: string) =>
  `coalesce(${t}.close_date, substr(${t}.closed_at, 1, 10), substr(${t}.created_at, 1, 10))`;

/** SQL for what was kept of a payment (table alias `p`): the amount, less what was refunded. */
export const PAYMENT_KEPT = (p: string) =>
  `(${p}.amount_cents - (SELECT coalesce(sum(b.amount_cents), 0) FROM refunds b
     WHERE b.payment_id = ${p}.id AND b.status = 'done'))`;

/**
 * SQL for every sum of money that came in, once each: payments on SAM's own invoices, and paid
 * orders of the business's online shops (which have no invoice in SAM), less what went back.
 */
export const MONEY_IN = `(SELECT p.paid_at, p.method, i.currency, i.contact_id, ${PAYMENT_KEPT('p')} AS kept
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
  UNION ALL SELECT o.paid_at, 'online shop', o.currency, o.contact_id, o.paid_cents - o.refunded_cents
    FROM shop_orders o WHERE o.paid_at IS NOT NULL)`;

/**
 * Converts whole cents from one currency to another with the rate in effect on `day`
 * (default today). Null when either currency has no rate.
 */
export function convertCents(
  ctx: Ctx,
  cents: number,
  from: string,
  to: string,
  day?: string,
): number | null {
  if (from === to) return cents;
  const row = ctx.db
    .prepare(`SELECT ${convertedSql(ctx, '@amount', '@cur', '@day', to)} AS v`)
    .get({ amount: cents, cur: from, day: day ?? today(ctx) }) as { v: number | null };
  return row.v === null ? null : Math.round(row.v);
}

/** The same, into the home currency. */
export const toHomeCents = (ctx: Ctx, cents: number, from: string, day?: string) =>
  convertCents(ctx, cents, from, defaultCurrency(ctx), day);

/** Currencies that records use but that have no exchange rate, so totals leave them out. */
export function missingRates(ctx: Ctx): string[] {
  const rows = ctx.db
    .prepare(
      `SELECT DISTINCT currency FROM (
         SELECT currency FROM deals WHERE archived_at IS NULL AND amount_cents IS NOT NULL
         UNION SELECT currency FROM products
         UNION SELECT currency FROM quotes
         UNION SELECT currency FROM invoices
         UNION SELECT currency FROM price_lists
         UNION SELECT currency FROM shop_orders
         UNION SELECT currency FROM recurring_invoices)
       WHERE currency <> ? AND currency NOT IN (SELECT currency FROM exchange_rates)
       ORDER BY currency`,
    )
    .all(defaultCurrency(ctx)) as { currency: string }[];
  return rows.map((r) => r.currency);
}

export function currencySetup(ctx: Ctx): CurrencySetup {
  const rows = ctx.db
    .prepare(
      `SELECT r.* FROM exchange_rates r
       WHERE r.day = (SELECT max(day) FROM exchange_rates x WHERE x.currency = r.currency)
       ORDER BY r.currency`,
    )
    .all() as RateRow[];
  return {
    home: defaultCurrency(ctx),
    rates: rows.map(fromRow),
    missing: missingRates(ctx),
    autoUpdate: ratesAutoUpdate(ctx),
  };
}

/** Every rate a currency has had, newest first. */
export function rateHistory(ctx: Ctx, currency: string): ExchangeRate[] {
  const rows = ctx.db
    .prepare('SELECT * FROM exchange_rates WHERE currency = ? ORDER BY day DESC')
    .all(parseInput(currencyInput, currency, 'currency')) as RateRow[];
  return rows.map(fromRow);
}

// Built on first use: settings imports this file, so money.ts may not be loaded yet.
const setSchema = () =>
  z.object({ currency: currencyInput, rate: rateInput, day: dayInput.optional() }).strict();

function upsert(ctx: Ctx, r: Omit<RateRow, 'updated_at'>, keepManual: boolean): boolean {
  const res = ctx.db
    .prepare(
      `INSERT INTO exchange_rates (currency, day, rate, source, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(currency, day) DO UPDATE SET rate = excluded.rate, source = excluded.source,
         updated_at = excluded.updated_at
       WHERE NOT (? AND exchange_rates.source = 'manual')`,
    )
    .run(r.currency, r.day, r.rate, r.source, timestamp(ctx), keepManual ? 1 : 0);
  return res.changes > 0;
}

/** Sets a currency's rate from a day (default today), e.g. 1 GBP = 1.17 EUR is EUR 1.17. */
export function setExchangeRate(
  ctx: Ctx,
  input: { currency: string; rate: number; day?: string },
): ExchangeRate {
  const v = parseInput(setSchema(), input, 'exchange rate');
  const home = defaultCurrency(ctx);
  if (v.currency === home) {
    throw new SamError('VALIDATION', `${home} is the home currency; its rate is always 1`);
  }
  const day = v.day ?? today(ctx);
  upsert(ctx, { currency: v.currency, day, rate: v.rate, source: 'manual' }, false);
  audit(ctx, {
    action: 'currency.rate_set',
    summary: `Exchange rate from ${day}: 1 ${home} = ${String(v.rate)} ${v.currency}`,
  });
  const saved = ctx.db
    .prepare('SELECT * FROM exchange_rates WHERE currency = ? AND day = ?')
    .get(v.currency, day) as RateRow;
  return fromRow(saved);
}

/** Forgets every rate of a currency. Its records stay, but totals leave them out again. */
export function removeExchangeRate(ctx: Ctx, currency: string): void {
  const c = parseInput(currencyInput, currency, 'currency');
  const res = ctx.db.prepare('DELETE FROM exchange_rates WHERE currency = ?').run(c);
  if (res.changes === 0) throw new SamError('NOT_FOUND', `No exchange rate for ${c}`);
  audit(ctx, { action: 'currency.rate_removed', summary: `Removed exchange rates for ${c}` });
}

export function ratesAutoUpdate(ctx: Ctx): boolean {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(AUTO_KEY) as
    { value: string } | undefined;
  return row?.value === 'on';
}

export function setRatesAutoUpdate(ctx: Ctx, on: boolean): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(AUTO_KEY, on ? 'on' : 'off');
  audit(ctx, {
    action: 'currency.auto_update',
    summary: on ? 'Exchange rates update daily' : 'Exchange rates are set by hand',
  });
}

/**
 * When the home currency changes, every rate is re-based on the new one, day by day, using
 * the new home currency's own rate on that day. Without a rate for it, the old rates can't be
 * re-based and are cleared (fetch or type new ones).
 */
export function rebaseRates(ctx: Ctx, oldHome: string, newHome: string): void {
  if (oldHome === newHome) return;
  const rows = ctx.db.prepare('SELECT * FROM exchange_rates').all() as RateRow[];
  if (rows.length === 0) return;
  ctx.db.transaction(() => {
    if (!rows.some((r) => r.currency === newHome)) {
      ctx.db.prepare('DELETE FROM exchange_rates').run();
      return;
    }
    const pivot = ctx.db.prepare(`SELECT ${rateSql('@c', '@d')} AS v`);
    const next = rows
      .filter((r) => r.currency !== newHome)
      .map((r) => ({
        ...r,
        rate: r.rate / (pivot.get({ c: newHome, d: r.day }) as { v: number }).v,
      }));
    for (const r of rows.filter((x) => x.currency === newHome)) {
      next.push({ ...r, currency: oldHome, rate: 1 / r.rate });
    }
    ctx.db.prepare('DELETE FROM exchange_rates').run();
    const put = ctx.db.prepare(
      'INSERT OR REPLACE INTO exchange_rates (currency, day, rate, source, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const r of next) put.run(r.currency, r.day, r.rate, r.source, r.updated_at);
  })();
  audit(ctx, {
    action: 'currency.rebased',
    summary: `Home currency changed from ${oldHome} to ${newHome}; exchange rates re-based`,
  });
}

/** The free European Central Bank rates service (no key, no account). */
export const RATES_URL = 'https://api.frankfurter.dev/v1/latest';

const ratesReply = z.object({
  base: z.string(),
  date: dayInput,
  rates: z.record(z.string(), z.number().positive()),
});

/**
 * Fetches today's European Central Bank rates for the home currency and saves them for every
 * currency already in use or with a rate, plus `extra`. A rate typed by hand for the same day
 * is kept. Only exchange rates are sent and received: no business data leaves the device.
 */
export async function fetchExchangeRates(
  ctx: Ctx,
  options: { extra?: string[]; fetchImpl?: typeof fetch } = {},
): Promise<{ day: string; updated: string[]; unavailable: string[] }> {
  const home = defaultCurrency(ctx);
  const extra = parseInput(z.array(currencyInput).max(50), options.extra ?? [], 'currencies');
  const wanted = new Set([
    ...missingRates(ctx),
    ...(
      ctx.db.prepare('SELECT DISTINCT currency FROM exchange_rates').all() as {
        currency: string;
      }[]
    ).map((r) => r.currency),
    ...extra,
  ]);
  wanted.delete(home);
  if (wanted.size === 0) return { day: today(ctx), updated: [], unavailable: [] };
  let body: unknown;
  try {
    const res = await (options.fetchImpl ?? fetch)(`${RATES_URL}?base=${home}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new SamError(
        'CONFLICT',
        res.status === 404
          ? `The free rates service has no rates for ${home}; type the rates in by hand`
          : `The rates service answered ${String(res.status)}`,
      );
    }
    body = await res.json();
  } catch (cause) {
    if (cause instanceof SamError) throw cause;
    throw new SamError('CONFLICT', 'Could not reach the exchange rates service', { cause });
  }
  const parsed = ratesReply.safeParse(body);
  if (!parsed.success || parsed.data.base !== home) {
    throw new SamError('CONFLICT', 'The exchange rates service sent something unexpected');
  }
  const { date, rates } = parsed.data;
  const updated: string[] = [];
  const unavailable: string[] = [];
  ctx.db.transaction(() => {
    for (const c of [...wanted].sort()) {
      const rate = rates[c];
      if (rate === undefined) unavailable.push(c);
      else if (upsert(ctx, { currency: c, day: date, rate, source: 'fetched' }, true)) {
        updated.push(c);
      }
    }
  })();
  audit(ctx, {
    action: 'currency.rates_fetched',
    summary: `Fetched exchange rates for ${date}: ${updated.join(', ') || 'none changed'}`,
  });
  return { day: date, updated, unavailable };
}

/** Background job: once a day when switched on, fetch new rates. */
export async function refreshRatesIfDue(ctx: Ctx, fetchImpl?: typeof fetch): Promise<boolean> {
  if (!ratesAutoUpdate(ctx)) return false;
  const last = ctx.db
    .prepare("SELECT max(updated_at) AS v FROM exchange_rates WHERE source = 'fetched'")
    .get() as { v: string | null };
  if (last.v !== null && last.v.slice(0, 10) === today(ctx)) return false;
  await fetchExchangeRates(ctx, fetchImpl === undefined ? {} : { fetchImpl });
  return true;
}
