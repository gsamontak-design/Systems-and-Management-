import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContact,
  createInvoice,
  createProduct,
  createSupplier,
  getStock,
  productByCode,
  recordStockMovement,
  saveStockSettings,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
let vase: string;
beforeAll(async () => {
  h = await startHarness({ deps: { readBarcode: () => Promise.resolve(['4006381333931']) } });
  const { ctx } = h.app;
  vase = createProduct(ctx, { name: 'Glass vase', unitPrice: 20, barcode: '111' }).id;
  createProduct(ctx, { name: 'Clay pot', unitPrice: 8 });
  saveStockSettings(ctx, vase, { tracked: true, lowLevel: 2 });
  recordStockMovement(ctx, { productId: vase, reason: 'counted', quantity: 10 });
  createSupplier(ctx, { name: 'Glassworks' });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const field = (name: string | RegExp) => h.page.getByLabel(name);
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });

describe('stock in several places', () => {
  it('adds a place and moves some there', async () => {
    const { page, see } = h;
    await h.go('stock', 'Stock');
    await button('Rename Main place').click();
    await field('New name for Main place').fill('Shop');
    await button('Save name').click();
    await field('New place').fill('Van');
    await button('Add place').click();
    await button('Archive Van').waitFor();
    await button('Open stock of Glass vase').click();
    await field('How many to move').fill('40');
    await button('Move').click();
    await see('There are only 10 of Glass vase in Shop');
    await field('How many to move').fill('4');
    await button('Move').click();
    await see('Shop 6 · Van 4');
    await see('Glass vase: 10 in stock');
    await field('Quantity').fill('1');
    await field('Reason').selectOption('used');
    await field('Which place').selectOption({ label: 'Van' });
    await button('Save stock change').click();
    await see('Shop 6 · Van 3');
    await see(/Used from Van/);
    await h.shot('stock-places');
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
    await page.setViewportSize({ width: 1400, height: 900 });
    expect(h.errors).toEqual([]);
  });

  it('buys into a place and sells from one', async () => {
    const { page, see } = h;
    await h.go('purchase-orders', 'Purchase orders');
    await button('New order').click();
    await field('Supplier').selectOption({ label: 'Glassworks' });
    await field('Goods go to').selectOption({ label: 'Van' });
    await field('Product on line 1').selectOption({ label: 'Glass vase' });
    await field('Quantity on line 1').fill('2');
    await field('Cost each on line 1').fill('5');
    await button('Save order').click();
    await see(/goes to\s+Van/);
    await button('Mark as ordered').click();
    await button('Record delivery').click();
    await page.getByText('Arrived', { exact: true }).first().waitFor();
    const { ctx } = h.app;
    const places = () => Object.values(getStock(ctx, vase).places).sort();
    await expect.poll(places).toEqual([5, 6]);

    const inv = createInvoice(ctx, {
      contactId: createContact(ctx, { email: 'ivy@mail.example' }).id,
      lines: [{ productId: vase, quantity: 6 }],
    });
    await h.go(`money/${inv.id}`, /Draft|INV/);
    await field('Take the stock from').selectOption({ label: 'Van' });
    await see(/you have 5 there and 6 in other places, this needs 6/);
    await h.shot('invoice-stock-place');
    await field('Take the stock from').selectOption({ label: 'Shop' });
    await page.getByText(/Not enough in stock/).waitFor({ state: 'detached' });
    expect(h.errors).toEqual([]);
  });

  it('finds a product by scanning, and learns a new barcode from a photo', async () => {
    const { see } = h;
    await h.go('stock', 'Stock');
    // A scanner that plugs in types the number and presses Enter.
    await field('Barcode or code').fill('111');
    await field('Barcode or code').press('Enter');
    await see('Found Glass vase.');
    await see('Glass vase: 11 in stock');
    await field('Or a photo of the barcode').setInputFiles({
      name: 'photo.png',
      mimeType: 'image/png',
      buffer: Buffer.from('x'),
    });
    await see('No product has the barcode 4006381333931 yet.');
    await h.shot('barcode-unknown');
    await field('Which product is it?').selectOption({ label: 'Clay pot' });
    await button('Remember this barcode').click();
    await see('Saved. Scanning it finds the product from now on.');
    await see(/Stock isn’t counted for Clay pot/);
    expect(productByCode(h.app.ctx, '4006381333931')?.name).toBe('Clay pot');
    expect(h.errors).toEqual([]);
  });

  it('reads with the camera where the browser can (a pretend one here)', async () => {
    const { page, see } = h;
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.BarcodeDetector = class {
        detect() {
          return Promise.resolve([{ rawValue: '111' }]);
        }
      };
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: () =>
            w.allowed === true
              ? Promise.resolve(document.createElement('canvas').captureStream())
              : Promise.reject(new Error('no')),
        },
      });
      HTMLMediaElement.prototype.play = () => Promise.resolve();
    });
    await h.nav('Money');
    await page.getByRole('link', { name: 'Stock', exact: true }).click();
    await button('Use the camera').click();
    await see(/The camera could not be opened/);
    await button('Close the camera').click();
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).allowed = true;
    });
    await button('Use the camera').click();
    await see('Found Glass vase.');
    await button('Close the camera').waitFor({ state: 'detached' });
    expect(h.errors).toEqual([]);
  });
});
