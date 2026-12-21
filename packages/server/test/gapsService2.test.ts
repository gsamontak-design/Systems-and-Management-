import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachFile,
  createCompany,
  createContract,
  createProduct,
  createTicket,
  getSettings,
  initWorkspace,
  listNotifications,
  openWorkspaceDatabase,
  saveRelayConnection,
  saveSettings,
  type Ctx,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const settings = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 Market St',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Id {
  id: string;
}

/** A connected relay that says yes to everything; returns what was sent to it. */
function relay(ctx: Ctx) {
  saveRelayConnection(ctx, {
    url: 'https://relay.invalid',
    siteId: 'site_abcdefghijklmnop',
    pullKey: 'k'.repeat(32),
  });
  const real = globalThis.fetch;
  const sent: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith('https://relay.invalid')) return real(url, init);
    sent.push({ path: String(url).split('/').slice(6).join('/'), body: init?.body });
    return Promise.resolve(Response.json({ missing: [] }));
  });
  return sent;
}

describe('app API: business hours, contracts, stock, changes, status, expenses, health, documents', () => {
  it('business hours: set, cleared, and only by an admin', async () => {
    const { ok, call, ctx, base } = await owner();
    saveSettings(ctx, settings);
    const hours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
    expect(await ok('saveBusinessHours', { hours })).toEqual({ hours, live: false });
    expect(await ok('closedDays')).toEqual({ days: [], hasHours: true, hours });
    const bad = { ...hours, start: '18:00' };
    expect((await call('saveBusinessHours', { hours: bad })).status).toBe(400);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('saveBusinessHours', { hours })).toBe(403);
    expect(await ok('saveBusinessHours', { hours: null })).toEqual({ hours: null, live: false });
    expect(getSettings(ctx)?.businessHours).toBeUndefined();
  });

  it('contracts: a ticket says whether it is covered', async () => {
    const { ok, call, ctx, base, ids } = await owner();
    const ann = ids.ann ?? '';
    const c = await ok<Id>('createContract', {
      contract: { name: 'Care', contactId: ann, unit: 'tickets', included: 1 },
    });
    const t = createTicket(ctx, { subject: 'Help', contactId: ann });
    // Another ticket opened today may have used it already.
    expect(await ok('ticket', { id: t.id })).toMatchObject({
      coverage: { contract: { id: c.id } },
      changes: [],
    });
    await ok('updateContract', { id: c.id, patch: { included: 100 } });
    expect(await ok('ticket', { id: t.id })).toMatchObject({ coverage: { state: 'covered' } });
    expect(await ok('contract', { id: c.id })).toMatchObject({ included: 100 });
    expect(await ok('contracts', { contactId: ann })).toHaveLength(1);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('contracts')).toBe(200);
    expect(await viewer('deleteContract', { id: c.id })).toBe(403);
    await ok('deleteContract', { id: c.id });
    expect((await call('contract', { id: c.id })).status).toBe(404);
  });

  it('suppliers, stock and purchase orders', async () => {
    const { ok, call, ctx } = await owner();
    const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20 });
    const s = await ok<Id>('createSupplier', { supplier: { name: 'Glassworks' } });
    await ok('updateSupplier', { id: s.id, patch: { phone: '0123' } });
    expect(await ok('suppliers')).toMatchObject([{ phone: '0123' }]);
    await ok('saveStockSettings', { productId: vase.id, settings: { tracked: true, lowLevel: 2 } });
    const line = { productId: vase.id, quantity: 5, unitCost: 4 };
    const o = await ok<Id>('createPurchaseOrder', { order: { supplierId: s.id, lines: [line] } });
    await ok('updatePurchaseOrder', { id: o.id, patch: { notes: 'Ring first' } });
    await ok('placePurchaseOrder', { id: o.id });
    const { lines } = await ok<{ lines: Id[] }>('purchaseOrder', { id: o.id });
    const delivery = {
      id: o.id,
      lines: [{ lineId: lines[0]?.id, quantity: 3, alreadyReceived: 0 }],
    };
    expect(await ok('receivePurchaseOrder', delivery)).toMatchObject({ status: 'part_received' });
    expect((await call('receivePurchaseOrder', delivery)).status).toBe(409);
    await ok('recordStockMovement', {
      movement: { productId: vase.id, reason: 'sold', quantity: 1 },
    });
    expect(await ok('stock')).toMatchObject([{ onHand: 2, low: true }]);
    expect(await ok('stockMovements', { productId: vase.id })).toMatchObject([
      { reason: 'sold', byName: 'Sam' },
      { reason: 'received' },
    ]);
    expect(await ok('cancelPurchaseOrder', { id: o.id })).toMatchObject({ status: 'cancelled' });
    const draft = await ok<Id>('createPurchaseOrder', {
      order: { supplierId: s.id, lines: [line] },
    });
    await ok('deletePurchaseOrder', { id: draft.id });
    expect(await ok('purchaseOrders', { supplierId: s.id })).toHaveLength(1);
    expect(await ok('purchaseOrders')).toHaveLength(1);
  });

  it('change requests: staff ask, only an admin or owner says yes', async () => {
    const { ok, call, ctx, base } = await owner();
    const t = createTicket(ctx, { subject: 'Calls drop' });
    const change = {
      title: 'New router',
      reason: 'Calls drop',
      startsAt: '2026-12-10T18:00:00Z',
      undoPlan: 'Old one back in',
      ticketIds: [t.id],
    };
    const c = await ok<Id>('createChangeRequest', { change });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('requestChangeApproval', { id: c.id })).toBe(200);
    expect(await staff('decideChangeRequest', { id: c.id, decision: 'approved' })).toBe(403);
    expect((await call('decideChangeRequest', { id: c.id, decision: 'maybe' })).status).toBe(400);
    expect((await call('finishChangeRequest', { id: c.id, outcome: 'done' })).status).toBe(409);
    await ok('decideChangeRequest', { id: c.id, decision: 'approved', note: 'Go' });
    expect(await ok('changeRequests', { ticketId: t.id })).toMatchObject([{ status: 'approved' }]);
    expect(await ok('ticket', { id: t.id })).toMatchObject({ changes: [{ id: c.id }] });
    expect(await ok('finishChangeRequest', { id: c.id, outcome: 'done' })).toMatchObject({
      status: 'done',
    });
    const other = await ok<Id>('createChangeRequest', { change });
    await ok('updateChangeRequest', { id: other.id, patch: { risk: 'low' } });
    expect(await ok('changeRequest', { id: other.id })).toMatchObject({ risk: 'low' });
    await ok('deleteChangeRequest', { id: other.id });
    expect(await ok('changeRequests')).toHaveLength(1);
  });

  it('status page: every change goes online at once', async () => {
    const { ok, ctx } = await owner();
    interface Page {
      services: Id[];
      incidents: Id[];
      live: boolean;
    }
    const first = await ok<Page>('createStatusService', { service: { name: 'Shop' } });
    expect(first).toMatchObject({ url: null, live: false });
    const sent = relay(ctx);
    const id = first.services[0]?.id;
    await ok('updateStatusService', { id, patch: { state: 'slow' } });
    const { incidents } = await ok<Page>('openStatusIncident', {
      incident: { title: 'Slow', serviceId: id, state: 'down', message: 'Looking' },
    });
    const incident = incidents[0]?.id;
    const update = { message: 'Fixed', resolved: true };
    expect(await ok('addStatusUpdate', { id: incident, update })).toMatchObject({
      live: true,
      services: [{ state: 'working' }],
    });
    expect(sent.map((s) => s.path)).toEqual(['status', 'status', 'status']);
    await ok('deleteStatusIncident', { id: incident });
    await ok('deleteStatusService', { id });
    expect(await ok('statusPage')).toMatchObject({ services: [], incidents: [] });
  });

  it('expenses: recorded, totalled and billed once', async () => {
    const { ok, call, ctx } = await owner();
    const acme = createCompany(ctx, { name: 'Acme' });
    const e = await ok<Id>('createExpense', {
      expense: { amount: 12.5, category: 'Travel', companyId: acme.id, billable: true },
    });
    await ok('updateExpense', { id: e.id, patch: { note: 'Train' } });
    expect(await ok('expenses', { companyId: acme.id })).toMatchObject({
      expenses: [{ note: 'Train' }],
      totals: { byMonth: [{ month: '2026-12', totalCents: 1250 }] },
    });
    expect(await ok('billExpenses', { ids: [e.id] })).toMatchObject({ totalCents: 1250 });
    expect((await call('billExpenses', { ids: [e.id] })).status).toBe(409);
    const own = await ok<Id>('createExpense', { expense: { amount: 1, category: 'Stamps' } });
    await ok('deleteExpense', { id: own.id });
    expect((await call('expenses', { from: 'soon' })).status).toBe(400);
  });

  it('customer health: a list, and one customer', async () => {
    const { ok, call, ids } = await owner();
    const list = await ok<{ score: number }[]>('customersHealth');
    expect(list.map((h) => h.score)).toEqual(list.map((h) => h.score).sort((a, b) => a - b));
    expect(await ok('customerHealth', { type: 'contact', id: ids.ann })).toMatchObject({
      id: ids.ann,
    });
    expect((await call('customerHealth', { type: 'deal', id: ids.ann })).status).toBe(400);
  });

  it('documents: shared and turned off by link, taken offline with the file or person', async () => {
    const workspace = initWorkspace(tempDir('docs'), { name: 'Shop' });
    openWorkspaceDatabase(workspace).close();
    const { ok, call, ctx, ids } = await owner({ workspace });
    const sent = relay(ctx);
    const file = attachFile(ctx, workspace, {
      recordType: 'contact',
      recordId: ids.ann ?? '',
      name: 'quote.txt',
      data: Buffer.from('Hello').toString('base64'),
    });
    const shared = await ok<{ link: Id; live: boolean }>('createFileLink', {
      fileId: file.id,
      days: 7,
    });
    expect(shared).toMatchObject({ live: true, link: { live: true, opens: 0 } });
    expect(await ok('fileLinkOpens', { id: shared.link.id })).toEqual([]);
    expect(await ok('turnOffFileLink', { id: shared.link.id })).toMatchObject({
      link: { live: false },
    });
    await ok('createFileLink', { fileId: file.id });
    expect(await ok('fileLinks', { fileId: file.id })).toHaveLength(2);
    sent.length = 0;
    await ok('deleteFile', { id: file.id });
    expect(sent).toEqual([{ path: 'documents', body: '{"links":[]}' }]);
    // The evaluation server without a workspace folder has no files to share.
    const plain = await owner();
    expect((await plain.call('createFileLink', { fileId: 'x' })).status).toBe(409);
    expect((await call('createFileLink', { fileId: 'x' })).status).toBe(404);
  });

  it('the background jobs warn about contracts and publish the status page', async () => {
    const { ctx, ok } = await owner();
    saveSettings(ctx, settings);
    const acme = createCompany(ctx, { name: 'Acme' });
    createContract(ctx, {
      name: 'Care',
      companyId: acme.id,
      unit: 'hours',
      included: 5,
      endsOn: '2026-12-20',
    });
    await ok('createStatusService', { service: { name: 'Shop' } });
    const sent = relay(ctx);
    const job = createBackground(ctx, { model: null });
    await job.runJob('scores');
    await job.runJob('publish');
    expect(listNotifications(ctx, 'x').items.map((n) => n.type)).toContain('contract.ending');
    expect(sent.map((s) => s.path)).toContain('status');
  });
});
