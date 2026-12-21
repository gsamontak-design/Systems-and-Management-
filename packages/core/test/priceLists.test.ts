import { describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createInvoice,
  createProduct,
  createQuote,
  createRecurringInvoice,
  deletePriceList,
  getCompany,
  getPriceList,
  listPriceLists,
  mergeCompanies,
  missingRates,
  priceFor,
  savePriceList,
  setExchangeRate,
  updateCompany,
  updateInvoice,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const vase = createProduct(ctx, { name: 'Vase', unitPrice: 10, taxPercent: 20 });
  const rose = createProduct(ctx, { name: 'Rose', unitPrice: 2 });
  const list = savePriceList(ctx, {
    name: 'Trade',
    currency: 'usd',
    prices: [
      { productId: vase.id, minQuantity: 10, unitPrice: 7.5 },
      { productId: vase.id, unitPrice: 9 },
    ],
  });
  const shop = createCompany(ctx, { name: 'Shop', priceListId: list.id });
  const ann = createContact(ctx, { email: 'ann@shop.example', companyId: shop.id });
  return { ctx, vase, rose, list, shop, ann };
}

describe('price lists', () => {
  it('gives a company its own prices, by quantity, unless one is typed', () => {
    const { ctx, vase, rose, shop, ann } = setup();
    const price = (quantity: number, extra: object = {}) =>
      createInvoice(ctx, {
        companyId: shop.id,
        lines: [{ productId: vase.id, quantity, ...extra }],
      }).lines[0]?.unitPriceCents;
    expect([price(1), price(9.999), price(10), price(500)]).toEqual([900, 900, 750, 750]);
    expect(price(10, { unitPrice: 1 })).toBe(100);
    // A person at the company gets them too; other products and customers keep the usual price.
    const q = createQuote(ctx, {
      title: 'Q',
      contactId: ann.id,
      lines: [
        { productId: vase.id, quantity: 1 },
        { productId: rose.id, quantity: 1 },
      ],
    });
    expect(q.lines.map((l) => l.unitPriceCents)).toEqual([900, 200]);
    expect(q.lines[0]?.taxRateBp).toBe(2000);
    const lines = [{ productId: vase.id, quantity: 1 }];
    const plain = createInvoice(ctx, { lines });
    expect(plain.totalCents).toBe(1200);
    expect(updateInvoice(ctx, plain.id, { companyId: shop.id, lines }).totalCents).toBe(1080);
    expect(createRecurringInvoice(ctx, { contactId: ann.id, lines, unit: 'month' })).toMatchObject({
      amountCents: 1080,
    });
  });

  it('converts to the document currency and says when it cannot', () => {
    const { ctx, vase, list, shop } = setup();
    const ask = { productId: vase.id, quantity: 1, companyId: shop.id };
    expect(priceFor(ctx, { ...ask, currency: 'USD' })).toEqual({
      unitPriceCents: 900,
      priceList: 'Trade',
      pricedIn: 'USD',
    });
    savePriceList(
      ctx,
      { name: 'Trade', currency: 'EUR', prices: [{ productId: vase.id, unitPrice: 5 }] },
      list.id,
    );
    expect(missingRates(ctx)).toEqual(['EUR']);
    expect(priceFor(ctx, { ...ask, currency: 'USD' }).unitPriceCents).toBeNull();
    const lines = [{ productId: vase.id, quantity: 1 }];
    expect(() => createInvoice(ctx, { companyId: shop.id, lines })).toThrow('priced in EUR');
    setExchangeRate(ctx, { currency: 'EUR', rate: 0.5 });
    expect(createInvoice(ctx, { companyId: shop.id, lines }).subtotalCents).toBe(1000);
  });

  it('refuses double names, double tiers and unknown lists', () => {
    const { ctx, vase, list, shop } = setup();
    const base = { name: 'Trade', currency: 'USD', prices: [] };
    expect(() => savePriceList(ctx, base)).toThrow('already a price list');
    const p = { productId: vase.id, minQuantity: 5, unitPrice: 1 };
    expect(() => savePriceList(ctx, { ...base, name: 'B', prices: [p, p] })).toThrow('two prices');
    expect(() => getPriceList(ctx, 'nope')).toThrow('not found');
    expect(() => updateCompany(ctx, shop.id, { priceListId: 'nope' })).toThrow('not found');
    expect(listPriceLists(ctx)).toMatchObject([{ name: 'Trade', companies: 1 }]);
    deletePriceList(ctx, list.id);
    expect(listPriceLists(ctx)).toEqual([]);
    expect(getCompany(ctx, shop.id).priceListId).toBeNull();
  });

  it('keeps a list when two companies are merged', () => {
    const { ctx, list, shop } = setup();
    const main = createCompany(ctx, { name: 'Shop Ltd', country: 'GB' });
    updateCompany(ctx, shop.id, { postcode: 'AB1', employees: 4 });
    // The address is taken whole, never mixed from two companies.
    expect(mergeCompanies(ctx, main.id, shop.id)).toMatchObject({
      priceListId: list.id,
      country: 'GB',
      postcode: null,
      employees: 4,
    });
  });
});
