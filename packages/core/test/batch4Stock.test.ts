import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { createContact } from '../src/crm/contacts.js';
import { macBarcodeReader, scanPhoto } from '../src/revenue/barcodes.js';
import {
  invoiceStockPlace,
  setInvoiceStockPlace,
  stockShortages,
} from '../src/revenue/invoiceStock.js';
import { createInvoice, issueInvoice, voidInvoice } from '../src/revenue/invoices.js';
import {
  createProduct,
  listProducts,
  productByCode,
  updateProduct,
} from '../src/revenue/products.js';
import {
  createPurchaseOrder,
  placePurchaseOrder,
  receivePurchaseOrder,
  updatePurchaseOrder,
} from '../src/revenue/purchaseOrders.js';
import {
  getStock,
  moveStock,
  recordStockMovement,
  saveStockSettings,
  stockMovements,
} from '../src/revenue/stock.js';
import {
  createStockPlace,
  getStockPlace,
  listStockPlaces,
  updateStockPlace,
} from '../src/revenue/stockPlaces.js';
import { createSupplier } from '../src/revenue/suppliers.js';
import { makeCtx, tempDir } from './helpers.js';

function setup(count = 10) {
  const ctx = makeCtx();
  const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20 });
  saveStockSettings(ctx, vase.id, { tracked: true, lowLevel: 2 });
  recordStockMovement(ctx, { productId: vase.id, reason: 'counted', quantity: count });
  const van = createStockPlace(ctx, 'Van');
  return { ctx, vase, van };
}

describe('several stock places', () => {
  it('starts with one place that can be renamed but not put away', () => {
    const ctx = makeCtx();
    const [main] = listStockPlaces(ctx);
    expect(main).toMatchObject({ id: 'main', name: 'Main place', main: true });
    expect(updateStockPlace(ctx, 'main', { name: 'Shop' }).name).toBe('Shop');
    expect(() => updateStockPlace(ctx, 'main', { archived: true })).toThrow(/first place/);
    createStockPlace(ctx, 'Van');
    expect(() => createStockPlace(ctx, 'van')).toThrow(/already a place/);
    expect(() => updateStockPlace(ctx, 'main', { name: 'VAN' })).toThrow(/already a place/);
    expect(() => createStockPlace(ctx, ' ')).toThrow(/name/);
    expect(() => getStockPlace(ctx, 'nope')).toThrow(/not found/);
  });

  it('moves stock without changing the total, and never more than there is', () => {
    const { ctx, vase, van } = setup();
    const after = moveStock(ctx, {
      productId: vase.id,
      fromId: 'main',
      toId: van.id,
      quantity: 4,
      note: 'For Friday',
    });
    expect(after).toMatchObject({ onHand: 10, places: { main: 6, [van.id]: 4 } });
    expect(
      stockMovements(ctx, vase.id)
        .filter((m) => m.reason === 'moved')
        .map((m) => [m.placeName, m.quantity])
        .sort(),
    ).toEqual([
      ['Main place', -4],
      ['Van', 4],
    ]);
    const move = { productId: vase.id, fromId: van.id, toId: 'main' };
    expect(() => moveStock(ctx, { ...move, quantity: 5 })).toThrow(
      'There are only 4 of Vase in Van',
    );
    expect(() => moveStock(ctx, { ...move, toId: van.id, quantity: 1 })).toThrow(/two different/);
    expect(() => moveStock(ctx, { ...move, quantity: 0 })).toThrow(/how many/);
    saveStockSettings(ctx, vase.id, { tracked: false });
    expect(() => moveStock(ctx, { ...move, quantity: 1 })).toThrow(/isn't counted/);
  });

  it('counts, uses and refuses per place', () => {
    const { ctx, vase, van } = setup();
    const at = (reason: 'counted' | 'used', quantity: number) =>
      recordStockMovement(ctx, { productId: vase.id, reason, quantity, placeId: van.id });
    expect(at('counted', 3)).toMatchObject({ onHand: 13, places: { main: 10, [van.id]: 3 } });
    expect(() => at('used', 4)).toThrow('There are only 3 of Vase in Van');
    expect(at('used', 3).onHand).toBe(10);
  });

  it('keeps a place that is still used, and refuses one that was archived', () => {
    const { ctx, vase, van } = setup();
    moveStock(ctx, { productId: vase.id, fromId: 'main', toId: van.id, quantity: 1 });
    expect(() => updateStockPlace(ctx, van.id, { archived: true })).toThrow(/still has Vase/);
    moveStock(ctx, { productId: vase.id, fromId: van.id, toId: 'main', quantity: 1 });
    const supplier = createSupplier(ctx, { name: 'Glassworks' });
    const order = createPurchaseOrder(ctx, {
      supplierId: supplier.id,
      placeId: van.id,
      lines: [{ productId: vase.id, quantity: 5, unitCost: 3 }],
    });
    expect(order.placeName).toBe('Van');
    expect(() => updateStockPlace(ctx, van.id, { archived: true })).toThrow(/open purchase order/);
    updatePurchaseOrder(ctx, order.id, { placeId: 'main' });
    expect(updateStockPlace(ctx, van.id, { archived: true }).archivedAt).not.toBeNull();
    expect(updateStockPlace(ctx, van.id, { archived: true }).archivedAt).not.toBeNull();
    expect(() =>
      moveStock(ctx, { productId: vase.id, fromId: 'main', toId: van.id, quantity: 1 }),
    ).toThrow(/archived/);
    expect(updateStockPlace(ctx, van.id, { archived: false }).archivedAt).toBeNull();
  });

  it('puts what a purchase order brings into its place', () => {
    const { ctx, vase, van } = setup();
    const order = createPurchaseOrder(ctx, {
      supplierId: createSupplier(ctx, { name: 'Glassworks' }).id,
      placeId: van.id,
      lines: [{ productId: vase.id, quantity: 5, unitCost: 3 }],
    });
    placePurchaseOrder(ctx, order.id);
    receivePurchaseOrder(ctx, order.id, [
      { lineId: order.lines[0]?.id ?? '', quantity: 5, alreadyReceived: 0 },
    ]);
    expect(getStock(ctx, vase.id).places).toEqual({ main: 10, [van.id]: 5 });
  });

  it('sells from the chosen place, warns about it, and puts it back there', () => {
    const { ctx, vase, van } = setup(5);
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const inv = createInvoice(ctx, {
      contactId: ann.id,
      lines: [{ productId: vase.id, quantity: 2 }],
    });
    expect(invoiceStockPlace(ctx, inv.id).id).toBe('main');
    expect(stockShortages(ctx, inv.id)).toEqual([]);
    setInvoiceStockPlace(ctx, inv.id, van.id);
    expect(() => updateStockPlace(ctx, van.id, { archived: true })).toThrow(/draft invoice/);
    expect(stockShortages(ctx, inv.id)).toMatchObject([{ onHand: 0, needed: 2, elsewhere: 5 }]);
    moveStock(ctx, { productId: vase.id, fromId: 'main', toId: van.id, quantity: 3 });
    issueInvoice(ctx, inv.id);
    expect(getStock(ctx, vase.id).places).toEqual({ main: 2, [van.id]: 1 });
    expect(() => setInvoiceStockPlace(ctx, inv.id, 'main')).toThrow(/already taken/);
    voidInvoice(ctx, inv.id);
    expect(getStock(ctx, vase.id).places).toEqual({ main: 2, [van.id]: 3 });
    expect(() => setInvoiceStockPlace(ctx, 'nope', 'main')).toThrow(/not found/);
    expect(() => invoiceStockPlace(ctx, 'nope')).toThrow(/not found/);
  });

  it('keeps totals when the database is upgraded and brought back', () => {
    const db = openDatabase(':memory:');
    migrateUp(
      db,
      migrations.filter((m) => m.version < 76),
    );
    db.exec(`
      INSERT INTO products (id, name, unit_price_cents, currency, tax_rate_bp, stock_tracked, created_at, updated_at)
        VALUES ('p', 'Vase', 100, 'EUR', 0, 1, 'x', 'x');
      INSERT INTO stock_movements (id, product_id, quantity, reason, created_at)
        VALUES ('a', 'p', 7, 'counted', 'x'), ('b', 'p', -2, 'sold', 'x');`);
    const total = () =>
      db.prepare('SELECT sum(quantity) FROM stock_movements').pluck().get() as number;
    migrateUp(db, migrations);
    expect(total()).toBe(5);
    expect(db.prepare('SELECT DISTINCT place_id FROM stock_movements').pluck().all()).toEqual([
      'main',
    ]);
    db.exec(`INSERT INTO stock_places (id, name, created_at) VALUES ('v', 'Van', 'x');
      INSERT INTO stock_movements (id, product_id, place_id, quantity, reason, created_at)
        VALUES ('c', 'p', 'main', -3, 'moved', 'x'), ('d', 'p', 'v', 3, 'moved', 'x');`);
    migrateDown(db, migrations, 75);
    expect(total()).toBe(5);
    expect(db.prepare('SELECT count(*) FROM stock_movements').pluck().get()).toBe(2);
    db.close();
  });
});

// The stripes of an EAN-13 barcode, drawn as a picture, to read with the Mac's own reader.
function barcodePng(code: string): Buffer {
  const L = '0001101 0011001 0010011 0111101 0100011 0110001 0101111 0111011 0110111 0001011'
    .split(' ')
    .map(String);
  const flip = (s: string) =>
    Array.from(s)
      .map((c) => (c === '0' ? '1' : '0'))
      .join('');
  const parity =
    'LLLLLL LLGLGG LLGGLG LLGGGL LGLLGG LGGLLG LGGGLL LGLGLG LGLGGL LGGLGL'.split(' ')[
      Number(code[0])
    ] ?? '';
  const digit = (i: number) => L[Number(code[i])] ?? '';
  const left = [1, 2, 3, 4, 5, 6]
    .map((i) =>
      parity[i - 1] === 'L'
        ? digit(i)
        : Array.from(flip(digit(i)))
            .reverse()
            .join(''),
    )
    .join('');
  const right = [7, 8, 9, 10, 11, 12].map((i) => flip(digit(i))).join('');
  const bits = `${'0'.repeat(12)}101${left}01010${right}101${'0'.repeat(12)}`;
  const row = Buffer.from([
    0,
    ...Array.from(bits).flatMap((b) => Array<number>(4).fill(b === '1' ? 0 : 255)),
  ]);
  const raw = Buffer.concat(Array<Buffer>(200).fill(row));
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const b of body) crc = (crcTable[(crc ^ b) & 255] ?? 0) ^ (crc >>> 8);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([head, body, tail]);
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(row.length - 1, 0);
  size.writeUInt32BE(200, 4);
  size.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', size),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('barcodes', () => {
  it('finds a product by its barcode or its code', () => {
    const ctx = makeCtx();
    const vase = createProduct(ctx, {
      name: 'Vase',
      unitPrice: 20,
      sku: 'VAS-1',
      barcode: '036000291452',
    });
    expect(productByCode(ctx, ' 036000291452 ')?.id).toBe(vase.id);
    // Some scanners give the American number with a 0 in front.
    expect(productByCode(ctx, '0036000291452')?.id).toBe(vase.id);
    expect(productByCode(ctx, 'vas-1')?.id).toBe(vase.id);
    expect(productByCode(ctx, '4006381333931')).toBeNull();
    expect(productByCode(ctx, ' ')).toBeNull();
    expect(listProducts(ctx, { search: '036000291452' })).toHaveLength(1);
    const pot = createProduct(ctx, { name: 'Pot', unitPrice: 5 });
    expect(() => updateProduct(ctx, pot.id, { barcode: '0036000291452' })).toThrow(
      /Vase already has/,
    );
    expect(() => updateProduct(ctx, pot.id, { barcode: 'two words' })).toThrow(/without spaces/);
    expect(updateProduct(ctx, vase.id, { barcode: null }).barcode).toBeNull();
  });

  it('takes the first barcode in a photo that it knows', async () => {
    const ctx = makeCtx();
    const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20, barcode: '222' });
    const reads = (...codes: string[]) =>
      scanPhoto(ctx, Buffer.from('x'), () => Promise.resolve(codes));
    expect((await reads('111', '222')).product?.id).toBe(vase.id);
    expect(await reads('111')).toEqual({ code: '111', product: null });
    await expect(reads()).rejects.toThrow(/no barcode/);
  });

  it('says plainly when photos cannot be read here', () => {
    expect(() =>
      macBarcodeReader(tempDir('scan'), { platform: 'linux' })(Buffer.from('x')),
    ).toThrow(/Type the number/);
  });

  it('takes no notice of what macOS itself says around the answer', async () => {
    const program = join(tempDir('mac'), 'noisy');
    writeFileSync(
      program,
      `#!/bin/sh\necho 'E5RT error<answer>["222"]</answer>E5RT error'\necho 'E5RT error'\n`,
      {
        mode: 0o755,
      },
    );
    const read = macBarcodeReader(tempDir('scan'), { platform: 'darwin', program });
    expect(await read(Buffer.from('x'))).toEqual(['222']);
  });

  it.runIf(process.platform === 'darwin')('reads the stripes with the Mac itself', async () => {
    const codes = await macBarcodeReader(tempDir('scan'), { timeoutMs: 60_000 })(
      barcodePng('4006381333931'),
    );
    expect(codes).toEqual(['4006381333931']);
  });
});
