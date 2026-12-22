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
  /** Whether SAM fetches new rates by itself. */
  autoUpdate: boolean;
  /** When the rates service was last asked; null if never. */
  checkedAt: string | null;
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
const STATE_KEY = 'currency_rates_state';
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
  `coalesce((SELECT r.rate FROM exchange_rates r WHERE r.currency = ${cur} AND r.day <= ${day}
      ORDER BY r.day DESC LIMIT 1),
    (SELECT r.rate FROM exchange_rates r WHERE r.currency = ${cur} ORDER BY r.day LIMIT 1))`;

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

/** Every currency records use, with the first day one needs a rate for (null: only today's). */
const USED = `SELECT currency, min(day) AS day FROM (
    SELECT currency, min(${DEAL_DAY('d')}, substr(d.created_at, 1, 10)) AS day FROM deals d
      WHERE d.archived_at IS NULL AND d.amount_cents IS NOT NULL
    UNION ALL SELECT currency, coalesce(issue_date, substr(created_at, 1, 10)) FROM invoices
    UNION ALL SELECT currency, substr(min(ordered_at, coalesce(paid_at, ordered_at)), 1, 10) FROM shop_orders
    UNION ALL SELECT currency, NULL FROM quotes
    UNION ALL SELECT currency, NULL FROM products
    UNION ALL SELECT currency, NULL FROM price_lists
    UNION ALL SELECT currency, NULL FROM recurring_invoices)
  GROUP BY currency`;

/** Currencies that records use but that have no exchange rate, so totals leave them out. */
export function missingRates(ctx: Ctx): string[] {
  return ctx.db
    .prepare(
      `SELECT currency FROM (${USED}) WHERE currency <> ?
         AND currency NOT IN (SELECT currency FROM exchange_rates) ORDER BY currency`,
    )
    .pluck()
    .all(defaultCurrency(ctx)) as string[];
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
    checkedAt: readState(ctx)?.checkedAt ?? null,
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
       WHERE NOT (? AND exchange_rates.source = 'manual')
         AND (excluded.source = 'manual' OR excluded.rate <> exchange_rates.rate)`,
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

/** On unless somebody switched it off; it asks nothing while every record is in the home currency. */
export function ratesAutoUpdate(ctx: Ctx): boolean {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(AUTO_KEY) as
    { value: string } | undefined;
  return row?.value !== 'off';
}

export function setRatesAutoUpdate(ctx: Ctx, on: boolean): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(AUTO_KEY, on ? 'on' : 'off');
  audit(ctx, {
    action: 'currency.auto_update',
    summary: on ? 'Exchange rates update by themselves' : 'Exchange rates are set by hand',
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
    // The service is asked again, for rates against the new home currency.
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(STATE_KEY);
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

/**
 * The free Frankfurter service (no key, no account): one rate a day for each currency, put
 * together from what central banks publish. https://frankfurter.dev
 */
export const RATES_URL = 'https://api.frankfurter.dev/v2/rates';

const ratesReply = z.array(
  z.object({ date: dayInput, base: z.string(), quote: z.string(), rate: rateInput }),
);

interface RatesState {
  checkedAt: string;
  /** Before this the service has nothing newer, by its own word. */
  nextAt: string;
  /** For each currency asked about: from which day on. */
  since: Record<string, string>;
}

function readState(ctx: Ctx): RatesState | null {
  const saved = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(STATE_KEY) as string | undefined;
  return saved === undefined ? null : (JSON.parse(saved) as RatesState);
}

const HOUR_MS = 3_600_000;
/** A day's rate can still change a little for some days, as more banks publish theirs. */
const SETTLING_DAYS = 3;
// shortcut: older records use the first rate SAM has; go further back if a business needs it.
const HISTORY_DAYS = 3653;
const daysBefore = (day: string, n: number) =>
  new Date(Date.parse(day) - n * 24 * HOUR_MS).toISOString().slice(0, 10);

/** The currencies to have rates for, each with the first day that needs one. */
function wantedRates(ctx: Ctx, extra: readonly string[] = []): Map<string, string> {
  const now = today(ctx);
  const oldest = daysBefore(now, HISTORY_DAYS);
  const used = ctx.db
    .prepare(`${USED} UNION ALL SELECT DISTINCT currency, NULL FROM exchange_rates`)
    .all() as { currency: string; day: string | null }[];
  const out = new Map<string, string>();
  for (const { currency, day } of [...extra.map((c) => ({ currency: c, day: null })), ...used]) {
    const first = [out.get(currency) ?? now, day ?? now].sort()[0] ?? now;
    out.set(currency, first < oldest ? oldest : first);
  }
  out.delete(defaultCurrency(ctx));
  return out;
}

type Reply = z.infer<typeof ratesReply>;

/** Asks once for all of `currencies`; again only when the service doesn't know one of them. */
async function askRates(
  home: string,
  currencies: string[],
  from: string,
  fetchImpl: typeof fetch,
): Promise<{ rows: Reply; freshMs: number }> {
  let res: Response;
  let body: unknown;
  try {
    res = await fetchImpl(`${RATES_URL}?base=${home}&quotes=${currencies.join(',')}&from=${from}`, {
      // Ten years of days take the service some 20 seconds; a few days, less than one.
      signal: AbortSignal.timeout(
        from < daysBefore(new Date().toISOString().slice(0, 10), 90) ? 90_000 : 15_000,
      ),
    });
    body = await res.json().catch(() => null);
  } catch (cause) {
    throw new SamError('CONFLICT', 'Could not reach the exchange rates service', { cause });
  }
  if (res.status === 422) {
    // "invalid currency: ZZZ,QQQ"
    const said = String((body as { message?: unknown } | null)?.message).match(/\b[A-Z]{3}\b/g);
    if (said?.includes(home) === true) {
      throw new SamError(
        'CONFLICT',
        `The free rates service has no rates for ${home}; type the rates in by hand`,
      );
    }
    const known = currencies.filter((c) => said?.includes(c) !== true);
    if (known.length === 0) return { rows: [], freshMs: 0 };
    if (known.length < currencies.length) return askRates(home, known, from, fetchImpl);
  }
  if (!res.ok) {
    throw new SamError('CONFLICT', `The rates service answered ${String(res.status)}`);
  }
  const parsed = ratesReply.safeParse(body);
  if (!parsed.success || parsed.data.some((r) => r.base !== home)) {
    throw new SamError('CONFLICT', 'The exchange rates service sent something unexpected');
  }
  const age = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1];
  return { rows: parsed.data, freshMs: Number(age ?? 0) * 1000 };
}

/**
 * Fetches the rates that are missing or may have changed, for every currency already in use or
 * with a rate, plus `extra`: the days since the last time, and for a currency that is new here
 * every day back to its first record. A rate typed by hand for a day is kept. Only currency
 * codes and a date are sent: no business data leaves the device.
 */
export async function fetchExchangeRates(
  ctx: Ctx,
  options: { extra?: string[]; fetchImpl?: typeof fetch } = {},
): Promise<{ day: string; updated: string[]; unavailable: string[] }> {
  const home = defaultCurrency(ctx);
  const extra = parseInput(z.array(currencyInput).max(50), options.extra ?? [], 'currencies');
  const wanted = wantedRates(ctx, extra);
  if (wanted.size === 0) return { day: today(ctx), updated: [], unavailable: [] };
  const since = { ...readState(ctx)?.since };
  const latest = ctx.db
    .prepare("SELECT max(day) FROM exchange_rates WHERE currency = ? AND source = 'fetched'")
    .pluck();
  // At most two questions: the last days of what is known, and the whole past of what is new.
  const recent = new Map<string, string>();
  const whole = new Map<string, string>();
  for (const [c, first] of wanted) {
    const last = latest.get(c) as string | null;
    if (last !== null && since[c] !== undefined && since[c] <= first) {
      recent.set(c, daysBefore(last, SETTLING_DAYS));
    } else whole.set(c, first);
    since[c] = [since[c] ?? first, first].sort()[0] ?? first;
  }
  const replies = await Promise.all(
    [recent, whole]
      .filter((g) => g.size > 0)
      .map((g) =>
        askRates(
          home,
          [...g.keys()].sort(),
          [...g.values()].sort()[0] ?? today(ctx),
          options.fetchImpl ?? fetch,
        ),
      ),
  );
  if (defaultCurrency(ctx) !== home) {
    throw new SamError('CONFLICT', 'The home currency was just changed; update the rates again');
  }
  const rows = replies.flatMap((r) => r.rows).filter((r) => wanted.has(r.quote));
  const updated = new Set<string>();
  // The service says how long its answer stays the newest; without a word, a few hours.
  const fresh = Math.min(...replies.map((r) => r.freshMs).filter((ms) => ms > 0), 24 * HOUR_MS);
  const wait = replies.some((r) => r.freshMs > 0) ? Math.max(fresh, HOUR_MS) : 6 * HOUR_MS;
  const state: RatesState = {
    checkedAt: timestamp(ctx),
    nextAt: new Date(ctx.now().getTime() + wait).toISOString(),
    since,
  };
  ctx.db.transaction(() => {
    for (const r of rows) {
      const { quote: currency, date: day, rate } = r;
      if (upsert(ctx, { currency, day, rate, source: 'fetched' }, true)) updated.add(currency);
    }
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(STATE_KEY, JSON.stringify(state));
  })();
  const day =
    rows
      .map((r) => r.date)
      .sort()
      .at(-1) ?? today(ctx);
  if (updated.size > 0) {
    audit(ctx, {
      action: 'currency.rates_fetched',
      summary: `Fetched exchange rates for ${day}: ${[...updated].sort().join(', ')}`,
    });
  }
  return {
    day,
    updated: [...updated].sort(),
    unavailable: [...wanted.keys()].filter((c) => latest.get(c) === null).sort(),
  };
}

/** Background job: fetches when the service has something newer, or a record needs a new rate. */
export async function refreshRatesIfDue(ctx: Ctx, fetchImpl?: typeof fetch): Promise<boolean> {
  if (!ratesAutoUpdate(ctx)) return false;
  const wanted = wantedRates(ctx);
  if (wanted.size === 0) return false;
  const state = readState(ctx);
  const covered = [...wanted].every(([c, first]) => (state?.since[c] ?? '9') <= first);
  if (state !== null && covered && timestamp(ctx) < state.nextAt) return false;
  await fetchExchangeRates(ctx, fetchImpl === undefined ? {} : { fetchImpl });
  return true;
}
