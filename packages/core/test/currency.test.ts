import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { createDeal, pipelineSummary } from '../src/crm/deals.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { isSamError } from '../src/errors.js';
import { attributeRevenue } from '../src/insights/attribution.js';
import { forecast } from '../src/insights/forecast.js';
import { overview, runReport } from '../src/insights/reports.js';
import {
  convertCents,
  currencySetup,
  fetchExchangeRates,
  missingRates,
  rateHistory,
  refreshRatesIfDue,
  removeExchangeRate,
  setExchangeRate,
  setRatesAutoUpdate,
  toHomeCents,
} from '../src/revenue/currency.js';
import { createInvoice, issueInvoice, recordPayment } from '../src/revenue/invoices.js';
import { createProduct } from '../src/revenue/products.js';
import { createQuote } from '../src/revenue/quotes.js';
import { saveSettings } from '../src/settings/settings.js';
import { aiTools } from '../src/ai/tools.js';
import { exportCsv } from '../src/crm/export.js';
import { parseCsv } from '../src/util/csv.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  return ctx;
}

function err(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error('expected an error');
}

const reply =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('exchange rates', () => {
  it('sets dated rates and converts each record at the rate on its own day', () => {
    const ctx = setup();
    expect(convertCents(ctx, 1000, 'EUR', 'GBP')).toBeNull();
    setExchangeRate(ctx, { currency: 'eur', rate: 1.25, day: '2026-01-01' });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.1, day: '2026-06-01' });
    setExchangeRate(ctx, { currency: 'USD', rate: 1.3 });
    // 1 GBP = 1.25 EUR until June, then 1.10.
    expect(toHomeCents(ctx, 12_500, 'EUR', '2026-03-01')).toBe(10_000);
    expect(toHomeCents(ctx, 11_000, 'EUR', '2026-07-01')).toBe(10_000);
    // Before the first rate, the earliest rate is used.
    expect(toHomeCents(ctx, 12_500, 'EUR', '2025-01-01')).toBe(10_000);
    expect(toHomeCents(ctx, 500, 'GBP')).toBe(500);
    // Cross rate EUR -> USD goes through the home currency.
    expect(convertCents(ctx, 11_000, 'EUR', 'USD')).toBe(13_000);
    expect(convertCents(ctx, 100, 'JPY', 'GBP')).toBeNull();

    const s = currencySetup(ctx);
    expect(s.home).toBe('GBP');
    expect(s.rates.map((r) => [r.currency, r.rate, r.day])).toEqual([
      ['EUR', 1.1, '2026-06-01'],
      ['USD', 1.3, '2026-12-03'],
    ]);
    expect(rateHistory(ctx, 'EUR').map((r) => r.day)).toEqual(['2026-06-01', '2026-01-01']);
    expect(err(() => setExchangeRate(ctx, { currency: 'GBP', rate: 2 })).message).toContain(
      'home currency',
    );
    expect(err(() => setExchangeRate(ctx, { currency: 'EUR', rate: 0 })).code).toBe('VALIDATION');
    removeExchangeRate(ctx, 'USD');
    expect(toHomeCents(ctx, 100, 'USD')).toBeNull();
    expect(
      err(() => {
        removeExchangeRate(ctx, 'USD');
      }).code,
    ).toBe('NOT_FOUND');
  });

  it('lists currencies in use that have no rate', () => {
    const ctx = setup();
    createDeal(ctx, { name: 'A', amount: 10, currency: 'EUR' });
    createProduct(ctx, { name: 'Vase', unitPrice: 5, currency: 'USD' });
    createDeal(ctx, { name: 'B', amount: 10 });
    expect(missingRates(ctx)).toEqual(['EUR', 'USD']);
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.2 });
    expect(missingRates(ctx)).toEqual(['USD']);
  });

  it('re-bases rates when the home currency changes', () => {
    const ctx = setup();
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.2, day: '2026-01-01' });
    setExchangeRate(ctx, { currency: 'USD', rate: 1.5, day: '2026-01-01' });
    const before = convertCents(ctx, 12_000, 'EUR', 'USD', '2026-02-01');
    saveSettings(ctx, { defaultCurrency: 'USD' });
    expect(currencySetup(ctx).home).toBe('USD');
    // 1 USD = 1/1.5 GBP and 1.2/1.5 EUR.
    expect(rateHistory(ctx, 'GBP')[0]?.rate).toBeCloseTo(1 / 1.5, 10);
    expect(rateHistory(ctx, 'EUR')[0]?.rate).toBeCloseTo(0.8, 10);
    expect(rateHistory(ctx, 'USD')).toEqual([]);
    expect(toHomeCents(ctx, 12_000, 'EUR', '2026-02-01')).toBe(before);
    // A home currency with no rate can't re-base; the old rates are cleared.
    saveSettings(ctx, { defaultCurrency: 'JPY' });
    expect(currencySetup(ctx).rates).toEqual([]);
  });

  /** A stand-in for the rates service: `days` maps a day to its rates; it knows no XYZ. */
  function service(base: string, days: Record<string, Record<string, number>>, age?: number) {
    const asked: string[] = [];
    const fetchImpl = ((address: string) => {
      const url = new URL(address);
      const quotes = (url.searchParams.get('quotes') ?? '').split(',');
      const from = url.searchParams.get('from') ?? '';
      asked.push(`${quotes.join(',')} from ${from}`);
      expect(url.origin + url.pathname).toBe('https://api.frankfurter.dev/v2/rates');
      expect(url.searchParams.get('base')).toBe(base);
      if (quotes.includes('XYZ')) {
        return reply({ status: 422, message: 'invalid currency: XYZ' }, 422)(address);
      }
      const rows = Object.entries(days)
        .filter(([date]) => date >= from)
        .flatMap(([date, rates]) =>
          Object.entries(rates)
            .filter(([quote]) => quotes.includes(quote))
            .map(([quote, rate]) => ({ date, base, quote, rate })),
        );
      return Promise.resolve(
        new Response(JSON.stringify(rows), {
          headers: age === undefined ? {} : { 'Cache-Control': `public, max-age=${String(age)}` },
        }),
      );
    }) as typeof fetch;
    return { asked, fetchImpl };
  }

  it('fetches every day back to the first record, and keeps rates typed by hand', async () => {
    const ctx = setup();
    createDeal(ctx, { name: 'A', amount: 100, currency: 'EUR', closeDate: '2026-11-10' });
    createDeal(ctx, { name: 'B', amount: 10, currency: 'XYZ' });
    setExchangeRate(ctx, { currency: 'USD', rate: 1.4, day: '2026-12-02' });
    const s = service('GBP', {
      '2026-11-09': { EUR: 1.1 },
      '2026-11-10': { EUR: 1.25 },
      '2026-12-02': { EUR: 1.16, USD: 1.27, JPY: 190 },
      '2026-12-03': { EUR: 1.2, JPY: 200 },
    });
    const got = await fetchExchangeRates(ctx, { extra: ['jpy'], fetchImpl: s.fetchImpl });
    // One question for all; a second only because the service doesn't know XYZ.
    expect(s.asked).toEqual(['EUR,JPY,USD,XYZ from 2026-11-10', 'EUR,JPY,USD from 2026-11-10']);
    expect(got).toEqual({
      day: '2026-12-03',
      updated: ['EUR', 'JPY'],
      unavailable: ['USD', 'XYZ'],
    });
    expect(rateHistory(ctx, 'USD')).toMatchObject([{ rate: 1.4, source: 'manual' }]);
    // Each record at the rate of its own day; a day without one uses the last before it.
    expect(toHomeCents(ctx, 10_000, 'EUR', '2026-11-10')).toBe(8000);
    expect(toHomeCents(ctx, 10_000, 'EUR', '2026-11-20')).toBe(8000);
    expect(toHomeCents(ctx, 12_000, 'EUR')).toBe(10_000);
  });

  it('asks again only when there can be something new, and then only for the last days', async () => {
    const ctx = setup();
    const days: Record<string, Record<string, number>> = { '2026-12-03': { EUR: 1.2, CHF: 1.1 } };
    const s = service('GBP', days, 4 * 3600);
    // On by itself, but with everything in the home currency there is nothing to ask.
    expect(currencySetup(ctx)).toMatchObject({ autoUpdate: true, checkedAt: null });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(false);
    createDeal(ctx, { name: 'A', amount: 10, currency: 'EUR' });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(true);
    expect(currencySetup(ctx).checkedAt).toBe(ctx.now().toISOString());
    // The service said its answer stays the newest for four hours.
    ctx.advance(3 * 3_600_000);
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(false);
    // A record in a new currency doesn't wait.
    createDeal(ctx, { name: 'B', amount: 10, currency: 'CHF' });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(true);
    // Back after five days off: the days between are filled in, and a corrected rate is taken.
    ctx.advance(5 * DAY);
    Object.assign(days, { '2026-12-03': { EUR: 1.21 }, '2026-12-06': { EUR: 1.3 } });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(true);
    expect(rateHistory(ctx, 'EUR').map((r) => [r.day, r.rate])).toEqual([
      ['2026-12-06', 1.3],
      ['2026-12-03', 1.21],
    ]);
    // An earlier record needs the days before, too.
    createDeal(ctx, { name: 'C', amount: 10, currency: 'EUR', closeDate: '2026-01-05' });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(true);
    expect(s.asked).toEqual([
      'EUR from 2026-12-03',
      'EUR from 2026-11-30',
      'CHF from 2026-12-03',
      'CHF,EUR from 2026-11-30',
      'CHF from 2026-11-30',
      'EUR from 2026-01-05',
    ]);
    setRatesAutoUpdate(ctx, false);
    ctx.advance(DAY);
    expect(currencySetup(ctx).autoUpdate).toBe(false);
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(false);
  });

  it('asks afresh after the home currency changed, and says plainly what went wrong', async () => {
    const ctx = setup();
    createDeal(ctx, { name: 'A', amount: 10, currency: 'EUR' });
    await fetchExchangeRates(ctx, {
      fetchImpl: service('GBP', { '2026-12-03': { EUR: 1.2 } }).fetchImpl,
    });
    saveSettings(ctx, { defaultCurrency: 'EUR' });
    const s = service('EUR', { '2026-12-03': { GBP: 0.83 } });
    expect(await refreshRatesIfDue(ctx, s.fetchImpl)).toBe(true);
    expect(rateHistory(ctx, 'GBP')).toMatchObject([{ rate: 0.83 }]);
    const fails = (fetchImpl: typeof fetch, words: string) =>
      expect(fetchExchangeRates(ctx, { fetchImpl })).rejects.toThrow(words);
    await fails(reply({ message: 'invalid currency: EUR' }, 422), 'type the rates in by hand');
    await fails(reply({ message: 'odd' }, 422), 'answered 422');
    await fails(reply({}, 503), 'answered 503');
    await fails(reply({ base: 'USD' }), 'unexpected');
    await fails(reply([{ date: '2026-12-03', base: 'USD', quote: 'GBP', rate: 1 }]), 'unexpected');
    await fails(() => Promise.reject(new Error('offline')), 'Could not reach');
    // Nothing it could not read has changed a rate.
    expect(rateHistory(ctx, 'GBP')).toMatchObject([{ rate: 0.83 }]);
  });

  it('does not fetch when nothing needs a rate', async () => {
    const ctx = setup();
    const never = (() => Promise.reject(new Error('should not be called'))) as typeof fetch;
    expect(await fetchExchangeRates(ctx, { fetchImpl: never })).toEqual({
      day: '2026-12-03',
      updated: [],
      unavailable: [],
    });
  });
});

describe('money in other currencies', () => {
  it('prices a foreign product in the quote currency at today’s rate', () => {
    const ctx = setup();
    const c = createContact(ctx, { email: 'ann@mail.example' });
    const vase = createProduct(ctx, { name: 'Vase', unitPrice: 13, currency: 'USD' });
    const make = () =>
      createQuote(ctx, {
        title: 'Q',
        contactId: c.id,
        lines: [{ productId: vase.id, quantity: 2 }],
      });
    expect(err(make).message).toContain('Add an exchange rate');
    setExchangeRate(ctx, { currency: 'USD', rate: 1.3 });
    const q = make();
    expect(q.currency).toBe('GBP');
    expect(q.lines[0]?.unitPriceCents).toBe(1000);
    expect(q.totalCents).toBe(2000);
  });

  it('adds up deals, invoices and payments in the home currency everywhere', () => {
    const ctx = setup();
    const p = ensureDefaultPipeline(ctx);
    const stage = (name: string) => p.stages.find((s) => s.name === name)?.id ?? '';
    const c = createContact(ctx, { email: 'ann@mail.example' });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.25, day: '2026-01-01' });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.1, day: '2026-12-15' });
    createDeal(ctx, {
      name: 'Home',
      amount: 100,
      stageId: stage('Proposal'),
      closeDate: '2027-01-10',
    });
    createDeal(ctx, {
      name: 'Euro',
      amount: 110,
      currency: 'EUR',
      stageId: stage('Proposal'),
      closeDate: '2027-01-10',
    });
    createDeal(ctx, { name: 'Yen', amount: 5000, currency: 'JPY', stageId: stage('Proposal') });

    const proposal = pipelineSummary(ctx, p.id).find((s) => s.name === 'Proposal');
    expect(proposal?.home).toMatchObject({ currency: 'GBP', amountCents: 20_000, unconverted: 1 });
    const mine = (ownerId: string) =>
      pipelineSummary(ctx, p.id, { ownerId }).find((s) => s.name === 'Proposal')?.home.amountCents;
    expect([mine('none'), mine('someone')]).toEqual([20_000, 0]);

    const f = forecast(ctx, { months: 2 });
    expect(f.otherCurrency).toBe(1);
    const jan = f.months.find((m) => m.month === '2027-01');
    expect(jan?.bestCaseCents).toBe(20_000);

    const r = runReport(ctx, { object: 'deals', measure: 'sum', field: 'amount' });
    expect(r.currency).toBe('GBP');
    expect(r.total).toBe(20_000);
    expect(r.missingRates).toEqual(['JPY']);
    const byCurrency = runReport(ctx, {
      object: 'deals',
      measure: 'sum',
      field: 'amount',
      groupBy: 'currency',
    });
    expect(byCurrency.rows.map((x) => [x.key, x.value])).toEqual([
      ['EUR', 10_000],
      ['GBP', 10_000],
      ['JPY', 0],
    ]);
    // Only euro deals, shown in euros.
    const euros = runReport(ctx, {
      object: 'deals',
      measure: 'sum',
      field: 'amount',
      where: { currency: 'EUR' },
    });
    expect([euros.currency, euros.total, euros.totalText]).toEqual(['EUR', 11_000, '€110.00']);
    // Everything shown in euros.
    const inEuros = runReport(ctx, {
      object: 'deals',
      measure: 'sum',
      field: 'amount',
      currency: 'EUR',
    });
    expect(inEuros.total).toBe(22_000);

    // A euro invoice paid today converts at today's rate (1.25), not the later one.
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: c.id,
        currency: 'EUR',
        lines: [{ name: 'Flowers', unitPrice: 125, quantity: 1 }],
      }).id,
    );
    recordPayment(ctx, inv.id, { amount: 50, method: 'card' });
    const kpi = (key: string) => overview(ctx).kpis.find((k) => k.key === key)?.value;
    expect(kpi('revenue')).toBe(4000);
    expect(kpi('owed')).toBe(6000);
    expect(kpi('openPipeline')).toBe(20_000);
    expect(overview(ctx).missingRates).toEqual(['JPY']);
    // "Show amounts in": the same figures in euros, the overview's own text says so.
    const inEur = overview(ctx, { currency: 'EUR' });
    const eur = (key: string) => inEur.kpis.find((k) => k.key === key);
    expect(inEur.currency).toBe('EUR');
    expect(eur('openPipeline')?.value).toBe(22_000); // 100 home at 1.1 + 110 EUR
    expect(eur('openPipeline')?.text).toContain('220');
    expect(eur('revenue')?.value).toBe(5000);
    expect(() => overview(ctx, { currency: 'eur' })).toThrow('Not a currency code');
    const a = attributeRevenue(ctx);
    expect([a.totalRevenueCents, a.otherCurrencyPayments]).toEqual([4000, 0]);
  });
});

describe('AI tool', () => {
  it('lists rates, missing currencies and converts amounts', () => {
    const ctx = setup();
    const tool = aiTools().find((t) => t.name === 'exchange_rates');
    if (tool === undefined) throw new Error('no exchange_rates tool');
    const run = (args: unknown) => tool.run(ctx, tool.params.parse(args));
    createDeal(ctx, { name: 'A', amount: 10, currency: 'JPY' });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.25, day: '2026-12-01' });
    expect(run({ amount: 250, from: 'eur' })).toEqual({
      home: 'GBP',
      rates: ['1 GBP = 1.25 EUR (from 2026-12-01)'],
      missing: ['JPY'],
      converted: '€250.00 = £200.00',
    });
    expect(run({ amount: 1, from: 'JPY' })).toMatchObject({
      converted: 'No exchange rate between JPY and GBP',
    });
  });
});

describe('spreadsheet export', () => {
  it('adds each deal’s amount in the home currency, blank without a rate', () => {
    const ctx = setup();
    createDeal(ctx, { name: 'Euro', amount: 125, currency: 'EUR' });
    createDeal(ctx, { name: 'Yen', amount: 100, currency: 'JPY' });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.25 });
    const rows = parseCsv(exportCsv(ctx, 'deals').csv.slice(1));
    expect(rows[0]?.at(-1)).toBe('Amount (GBP)');
    expect(rows.slice(1).map((r) => [r[0], r[4], r.at(-1)])).toEqual([
      ['Euro', 'EUR', '100.00'],
      ['Yen', 'JPY', ''],
    ]);
  });
});
