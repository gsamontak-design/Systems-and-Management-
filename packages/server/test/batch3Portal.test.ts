import { afterEach, describe, expect, it } from 'vitest';
import {
  attachFile,
  createContact,
  createDeal,
  createPortalLink,
  initWorkspace,
  saveRelayConnection,
  setUserAccess,
  type DealPlan,
  type Readers,
} from '@sam/core';
import { OPERATIONS } from '../src/api.js';
import { createBackground } from '../src/connections.js';
import { mayUse } from '../src/limited.js';
import { pushPortal } from '../src/portalPush.js';
import { readersOf } from '../src/readers.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3]).toString('base64');
const relay = { url: 'https://relay.example', siteId: 'abcdefghijklmnop', pullKey: 'k'.repeat(43) };
const readers: Readers = {
  pdf: () => Promise.resolve({ pages: 1, text: [''] }),
  picture: () =>
    Promise.resolve([
      [
        { text: 'The Flower Market', x: 0, y: 0.9, h: 0.03 },
        { text: 'TOTAL £42.00', x: 0, y: 0.5, h: 0.03 },
      ],
    ]),
};
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
type Pushed<T> = T & { live: boolean; problem: string | null };

describe('the portal and plans', () => {
  it('shares a file, and says in words when the relay is too old for it', async () => {
    const workspace = initWorkspace(tempDir('portal ops'), { name: 'T' });
    let status = 404;
    const { ok, ctx, ids, base } = await owner({
      workspace,
      fetch: ((url: string) =>
        Promise.resolve(
          Response.json({ ok: true }, { status: url.includes('/portal/files') ? status : 200 }),
        )) as typeof fetch,
    });
    const file = attachFile(ctx, workspace, {
      recordType: 'contact',
      recordId: ids.ann ?? '',
      name: 'plan.txt',
      data: 'aGk=',
    });
    const share = (shared: boolean) =>
      ok<Pushed<object>>('sharePortalFile', { fileId: file.id, shared });
    expect(await share(true)).toMatchObject({ live: false, problem: null }); // No relay yet.
    saveRelayConnection(ctx, relay);
    createPortalLink(ctx, ids.ann ?? '');
    expect((await share(true)).problem).toMatch(/older version/);
    status = 500;
    expect(await share(true)).toMatchObject({ live: false });
    expect(await ok('portalShares', { fileIds: [file.id] })).toEqual([file.id]);
    expect(await ok('portalUploads', { contactId: ids.ann })).toEqual([]);
    expect(await share(false)).toMatchObject({ live: true });
    expect(await ok('portalShares', { fileIds: [file.id] })).toEqual([]);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('portalShares', { fileIds: [] })).toBe(200);
    expect(await viewer('sharePortalFile', { fileId: file.id, shared: true })).toBe(403);
  });

  it('a problem that is not ours to explain has no words, and pages go out all the same', async () => {
    const ctx = makeCtx();
    saveRelayConnection(ctx, relay);
    createPortalLink(ctx, createContact(ctx, { firstName: 'Ann' }).id);
    const asked: string[] = [];
    await pushPortal(ctx, {
      fetch: ((url: string) => {
        asked.push(url);
        return Promise.resolve(Response.json({ ok: true, adds: true }));
      }) as typeof fetch,
    });
    expect(asked.some((u) => u.includes('/portal'))).toBe(true);
  });

  it('plans: changed by the team, only for deals a person may see', async () => {
    const { ok, call, ctx, base, ids } = await owner();
    const deal = createDeal(ctx, { name: 'Wedding', contactId: ids.ann ?? '' });
    const step = { title: 'Pick a day', who: 'buyer', dueOn: '2026-12-20' };
    const made = await ok<Pushed<{ plan: DealPlan }>>('savePlanStep', { dealId: deal.id, step });
    expect(made).toMatchObject({ live: true, problem: null }); // Not shared: nothing to send.
    const id = made.plan.steps[0]?.id;
    expect(await ok('tickPlanStep', { dealId: deal.id, id, done: true })).toMatchObject({
      plan: { steps: [{ doneBy: 'Sam' }] },
    });
    expect(
      await ok('setPlanSharing', { dealId: deal.id, sharing: { inPortal: true } }),
    ).toMatchObject({ live: false, plan: { inPortal: true } });
    expect(await ok('createPlanLink', { dealId: deal.id, days: 5 })).toMatchObject({
      plan: { link: { url: null } },
    });
    expect(await ok('stopPlanLink', { dealId: deal.id })).toMatchObject({ plan: { link: null } });
    expect(await ok('deletePlanStep', { dealId: deal.id, id })).toMatchObject({
      plan: { steps: [] },
    });
    expect((await call('savePlanStep', { dealId: 'x', step })).status).toBe(404);

    const kim = await teammate(ctx, base, 'staff');
    const user = ctx.db
      .prepare("SELECT id FROM users WHERE name = 'staff'")
      .pluck()
      .get() as string;
    const limited = setUserAccess(ctx, user, { sees: 'own', team: null });
    expect(await kim('dealPlan', { dealId: deal.id })).toBe(404);
    expect(await kim('savePlanStep', { dealId: deal.id, step })).toBe(404);
    const may = (name: string) => {
      const found = OPERATIONS[name];
      return found !== undefined && mayUse(limited, name, found);
    };
    expect(['savePlanStep', 'tickPlanStep', 'sharePortalFile'].map(may)).toEqual([
      true,
      true,
      true,
    ]);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('dealPlan', { dealId: deal.id })).toBe(200);
    expect(await viewer('tickPlanStep', { dealId: deal.id, id, done: true })).toBe(403);
  });
});

describe('receipts', () => {
  it('are read, checked, saved, downloaded and deleted', async () => {
    const workspace = initWorkspace(tempDir('receipt ops'), { name: 'T' });
    const { ok, raw, ctx, base } = await owner({ workspace, readers });
    const read = await ok('readReceipt', { name: 'r.png', data: PNG });
    expect(read).toMatchObject({ shop: { value: 'The Flower Market' }, date: null });
    const receipt = {
      file: { name: 'r.png', data: PNG },
      expense: { amount: 42, category: 'Flowers', spentOn: '2026-12-01' },
    };
    const { saved } = await ok<{ saved: { id: string } }>('saveReceipt', { receipt });
    expect(await ok('saveReceipt', { receipt })).toHaveProperty('duplicates');
    const down = await raw('downloadReceipt', { expenseId: saved.id });
    expect(down.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await down.arrayBuffer()).toString('base64')).toBe(PNG);
    await ok('deleteExpense', { id: saved.id });
    expect((await raw('downloadReceipt', { expenseId: saved.id })).status).toBe(404);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('readReceipt', { name: 'r.png', data: PNG })).toBe(403);
    expect(await viewer('saveReceipt', { receipt })).toBe(403);
  });

  it('need the running app', async () => {
    const { call } = await owner();
    expect((await call('readReceipt', { name: 'r.png', data: PNG })).status).not.toBe(200);
    expect(() => readersOf({}).pdf(Buffer.from('x'))).toThrow();
    const real = readersOf({ workspace: initWorkspace(tempDir('real'), { name: 'T' }) });
    expect(Object.keys(real)).toEqual(['pdf', 'picture']);
  });
});

it('has the step “Read a document” in the running app', () => {
  const ctx = makeCtx();
  const bg = createBackground(ctx, {
    model: null,
    chatModel: null,
    workspace: initWorkspace(tempDir('steps'), { name: 'T' }),
    deps: { readers, fetch: () => Promise.reject(new Error('offline')) },
  });
  stops.push(() => {
    bg.stop();
  });
  expect(bg.registry.get('read_document')?.label).toBe('Read a document');
});
