import { describe, expect, it } from 'vitest';
import type { ProductStock, StockPlace } from '@sam/core';
import { owner, teammate } from './kit.js';

describe('stock places and barcodes', () => {
  it('moves stock, chooses an invoice’s place and finds products', async () => {
    const { ctx, ids, ok, call, base } = await owner({
      readBarcode: () => Promise.resolve(['4006381333931']),
    });
    const vase = await ok<{ id: string }>('createProduct', {
      product: { name: 'Vase', unitPrice: 20, barcode: '4006381333931' },
    });
    await ok('saveStockSettings', { productId: vase.id, settings: { tracked: true } });
    await ok('recordStockMovement', {
      movement: { productId: vase.id, reason: 'counted', quantity: 4 },
    });
    const van = await ok<StockPlace>('createStockPlace', { name: 'Van' });
    await ok('updateStockPlace', { id: van.id, patch: { name: 'Blue van' } });
    const move = { productId: vase.id, fromId: 'main', toId: van.id, quantity: 3 };
    expect(await ok<ProductStock>('moveStock', { move })).toMatchObject({ onHand: 4 });
    expect((await call('moveStock', { move })).body.error?.message).toBe(
      'There are only 1 of Vase in Main place',
    );
    expect(await ok<StockPlace[]>('stockPlaces')).toHaveLength(2);

    const invoice = await ok<{ id: string }>('createInvoice', {
      invoice: { contactId: ids.ann, lines: [{ productId: vase.id, quantity: 2 }] },
    });
    await ok('setInvoiceStockPlace', { id: invoice.id, placeId: van.id });
    expect(await ok('invoiceStockPlace', { id: invoice.id })).toMatchObject({ name: 'Blue van' });

    const found = { product: { id: vase.id } };
    expect(await ok('findByBarcode', { code: '4006381333931' })).toMatchObject(found);
    expect(await ok('findByBarcode', { data: 'eA==' })).toMatchObject(found);
    expect((await call('findByBarcode', {})).status).toBe(400);

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('stockPlaces')).toBe(200);
    expect(await viewer('findByBarcode', { code: 'x' })).toBe(200);
    expect(await viewer('moveStock', { move })).toBe(403);
    expect(await viewer('createStockPlace', { name: 'x' })).toBe(403);
    expect(await viewer('setInvoiceStockPlace', { id: 'x', placeId: 'main' })).toBe(403);
  });

  it('says a photo needs the SAM app when there is no folder to read it in', async () => {
    const { call } = await owner();
    expect((await call('findByBarcode', { data: 'eA==' })).body.error?.message).toMatch(
      /in the SAM app/,
    );
  });
});
