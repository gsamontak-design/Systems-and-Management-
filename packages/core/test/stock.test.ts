import { describe, expect, it } from 'vitest';
import { createProduct } from '../src/revenue/products.js';
import {
  cancelPurchaseOrder,
  createPurchaseOrder,
  deletePurchaseOrder,
  getPurchaseOrder,
  listPurchaseOrders,
  placePurchaseOrder,
  receivePurchaseOrder,
  updatePurchaseOrder,
} from '../src/revenue/purchaseOrders.js';
import {
  getStock,
  listStock,
  recordStockMovement,
  saveStockSettings,
  stockMovements,
} from '../src/revenue/stock.js';
import { createSupplier, listSuppliers, updateSupplier } from '../src/revenue/suppliers.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

function setup() {
  const base = makeCtx();
  const sam = createFirstOwner(base, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  const ctx = { ...base, actor: actorFor(sam) };
  const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20 });
  const supplier = createSupplier(ctx, { name: 'Glassworks', email: 'hi@glass.example' });
  return { ctx, sam, vase, supplier };
}

describe('suppliers', () => {
  it('are kept, changed and archived', () => {
    const { ctx, supplier } = setup();
    expect(updateSupplier(ctx, supplier.id, { phone: '0123', notes: 'Fast' })).toMatchObject({
      name: 'Glassworks',
      phone: '0123',
    });
    const archived = updateSupplier(ctx, supplier.id, { archived: true });
    expect(archived.archivedAt).not.toBeNull();
    expect(updateSupplier(ctx, supplier.id, { archived: true }).archivedAt).toBe(
      archived.archivedAt,
    );
    expect(listSuppliers(ctx)).toEqual([]);
    expect(listSuppliers(ctx, { includeArchived: true })).toHaveLength(1);
    expect(() =>
      createPurchaseOrder(ctx, {
        supplierId: supplier.id,
        lines: [{ name: 'x', quantity: 1, unitCost: 1 }],
      }),
    ).toThrow(/archived/);
    expect(updateSupplier(ctx, supplier.id, { archived: false }).archivedAt).toBeNull();
    expect(() => createSupplier(ctx, { name: ' ' })).toThrow(/Invalid supplier/);
    expect(() => updateSupplier(ctx, 'nope', {})).toThrow(/not found/);
  });
});

describe('stock', () => {
  it('changes only through movements with a reason', () => {
    const { ctx, vase } = setup();
    const move = (reason: 'sold' | 'counted' | 'returned' | 'damaged', quantity: number) =>
      recordStockMovement(ctx, { productId: vase.id, reason, quantity });
    expect(() => move('counted', 5)).toThrow(/isn't counted/);
    saveStockSettings(ctx, vase.id, { tracked: true });
    expect(move('counted', 10).onHand).toBe(10);
    expect(move('sold', 3).onHand).toBe(7);
    expect(move('returned', 1).onHand).toBe(8);
    expect(move('counted', 8).onHand).toBe(8);
    expect(() => move('damaged', 9)).toThrow(/only 8 of Vase/);
    expect(() => move('sold', 0)).toThrow(/how many/);
    expect(stockMovements(ctx, vase.id).map((m) => [m.reason, m.quantity, m.byName])).toEqual([
      ['returned', 1, 'Sam'],
      ['sold', -3, 'Sam'],
      ['counted', 10, 'Sam'],
    ]);
    expect(saveStockSettings(ctx, vase.id, { tracked: false })).toMatchObject({ onHand: 8 });
    expect(listStock(ctx)).toEqual([]);
  });

  it('tells the team each time it becomes low, not while it stays low', () => {
    const { ctx, sam, vase } = setup();
    const texts = () =>
      listNotifications(ctx, sam.id)
        .items.filter((n) => n.type === 'stock.low')
        .map((n) => n.text);
    saveStockSettings(ctx, vase.id, { tracked: true });
    recordStockMovement(ctx, { productId: vase.id, reason: 'counted', quantity: 5 });
    saveStockSettings(ctx, vase.id, { lowLevel: 3 });
    expect(texts()).toEqual([]);
    recordStockMovement(ctx, { productId: vase.id, reason: 'used', quantity: 2 });
    recordStockMovement(ctx, { productId: vase.id, reason: 'used', quantity: 1 });
    expect(texts()).toEqual(['Vase is running low: 3 left']);
    recordStockMovement(ctx, { productId: vase.id, reason: 'counted', quantity: 9 });
    recordStockMovement(ctx, { productId: vase.id, reason: 'sold', quantity: 9 });
    expect(texts()).toHaveLength(2);
    expect(listStock(ctx)[0]?.low).toBe(true);
  });
});

describe('purchase orders', () => {
  it('add what arrives to stock exactly once', () => {
    const { ctx, vase, supplier } = setup();
    saveStockSettings(ctx, vase.id, { tracked: true });
    const draft = createPurchaseOrder(ctx, {
      supplierId: supplier.id,
      lines: [
        { productId: vase.id, quantity: 10, unitCost: 4.25 },
        { name: 'Delivery', quantity: 1, unitCost: 12 },
      ],
    });
    expect(draft).toMatchObject({ number: 1, status: 'draft', totalCents: 5450 });
    const [vases, delivery] = draft.lines;
    const receive = (lineId: string | undefined, quantity: number, alreadyReceived: number) =>
      receivePurchaseOrder(ctx, draft.id, [{ lineId: lineId ?? '', quantity, alreadyReceived }]);
    expect(() => receive(vases?.id, 1, 0)).toThrow(/isn't waiting/);
    placePurchaseOrder(ctx, draft.id);
    expect(receive(vases?.id, 4, 0).status).toBe('part_received');
    // The same delivery sent twice, too many, or a line of another order: nothing changes.
    expect(() => receive(vases?.id, 4, 0)).toThrow(/already recorded/);
    expect(() => receive(vases?.id, 7, 4)).toThrow(/Only 6 more/);
    expect(() => receive('nope', 1, 0)).toThrow(/not found/);
    const line = { lineId: vases?.id ?? '', quantity: 6, alreadyReceived: 4 };
    expect(() => receivePurchaseOrder(ctx, draft.id, [line, line])).toThrow(/already recorded/);
    expect(getStock(ctx, vase.id).onHand).toBe(4);
    const done = receivePurchaseOrder(ctx, draft.id, [
      line,
      { lineId: delivery?.id ?? '', quantity: 1, alreadyReceived: 0 },
    ]);
    expect(done.status).toBe('received');
    expect(done.receivedAt).not.toBeNull();
    expect(getStock(ctx, vase.id).onHand).toBe(10);
    expect(stockMovements(ctx, vase.id)[0]).toMatchObject({ reason: 'received', orderNumber: 1 });
    expect(() => receive(vases?.id, 1, 10)).toThrow(/isn't waiting/);
    expect(() => cancelPurchaseOrder(ctx, draft.id)).toThrow(/received in full/);
  });

  it('can change or be deleted only as drafts, and be cancelled after', () => {
    const { ctx, vase, supplier } = setup();
    const line = { productId: vase.id, quantity: 2, unitCost: 3 };
    const o = createPurchaseOrder(ctx, { supplierId: supplier.id, lines: [line] });
    expect(() =>
      createPurchaseOrder(ctx, { supplierId: supplier.id, lines: [{ quantity: 1, unitCost: 1 }] }),
    ).toThrow(/Line 1 needs/);
    expect(
      updatePurchaseOrder(ctx, o.id, {
        supplierId: supplier.id,
        currency: 'eur',
        expectedOn: '2026-12-24',
        notes: 'Ring first',
        lines: [{ ...line, quantity: 5, name: 'Blue vase' }],
      }),
    ).toMatchObject({ currency: 'EUR', totalCents: 1500, lines: [{ name: 'Blue vase' }] });
    expect(updatePurchaseOrder(ctx, o.id, {})).toMatchObject({ notes: 'Ring first' });
    placePurchaseOrder(ctx, o.id);
    expect(() => updatePurchaseOrder(ctx, o.id, { notes: 'x' })).toThrow(/already ordered/);
    expect(() => {
      deletePurchaseOrder(ctx, o.id);
    }).toThrow(/already ordered/);
    // Not counted, so receiving it changes no stock.
    receivePurchaseOrder(ctx, o.id, [
      { lineId: getPurchaseOrder(ctx, o.id).lines[0]?.id ?? '', quantity: 1, alreadyReceived: 0 },
    ]);
    expect(getStock(ctx, vase.id).onHand).toBe(0);
    expect(cancelPurchaseOrder(ctx, o.id).status).toBe('cancelled');
    expect(cancelPurchaseOrder(ctx, o.id).status).toBe('cancelled');
    const second = createPurchaseOrder(ctx, { supplierId: supplier.id, lines: [line] });
    expect(second.number).toBe(2);
    deletePurchaseOrder(ctx, second.id);
    expect(listPurchaseOrders(ctx).map((x) => x.number)).toEqual([1]);
    expect(listPurchaseOrders(ctx, { supplierId: 'other' })).toEqual([]);
    expect(() => getPurchaseOrder(ctx, second.id)).toThrow(/not found/);
  });
});
