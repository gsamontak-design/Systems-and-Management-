import { expect, it } from 'vitest';
import { createContact, createUser, listAudit, type ChatModel } from '@sam/core';
import { owner } from './kit.js';

it('shows what left, keeps the strict switch for the owner, and seals a client', async () => {
  const model: ChatModel = {
    name: 'fake',
    chat: () => Promise.resolve({ content: 'Fine.', toolCalls: [] }),
  };
  const { ctx, ok, call } = await owner({ model });
  const signIn = (email: string) => ok('login', { email, password: 'a long password' });
  const admin = createUser(ctx, { email: 'adam@x.example', name: 'Adam', password: 'a long password', role: 'admin' }); // prettier-ignore
  const ann = createContact(ctx, { firstName: 'Zelda', lastName: 'Sealed' });

  expect(await ok('whatLeft')).toMatchObject({ lines: [], aiTimes: 0, owner: true });
  await ok('setNothingLeaves', { on: true });
  expect(await ok('whatLeft')).toMatchObject({ nothingForAi: true });
  expect(await ok('plugState')).toMatchObject({ ai: true, last: null });

  await ok('sealClient', { client: { kind: 'contact', recordId: ann.id } });
  expect(await ok('sealedClients')).toMatchObject([{ name: 'Zelda Sealed', aiMayRead: false }]);
  await ok('contact', { id: ann.id });
  const opened = () => listAudit(ctx, {}).items.filter((a) => a.action === 'sealed.opened').length;
  expect(opened()).toBe(1);

  await signIn(admin.email);
  expect((await call('contact', { id: ann.id })).status).toBe(404);
  expect(JSON.stringify(await ok('contacts', {}))).not.toContain('Zelda');
  expect((await call('setNothingLeaves', { on: false })).status).toBe(403);
  expect(opened()).toBe(1);
  // A whole copy of the data would hold what this person may not see.
  for (const op of ['exportDataNow']) expect((await call(op)).status).toBe(403);
});

it('checks a new bank account and hands out the receipts of the AI', async () => {
  const { ctx, ok, call, raw } = await owner();
  const s = await ok('createSupplier', { supplier: { name: 'Petal Farm', phone: '+44 1' } });
  const bill = (payTo: string) =>
    ok('createBill', { bill: { supplierId: s.id, amount: 10, dueOn: '2026-12-10', payTo } });
  await bill('11112222');
  const changed = await bill('33334444');
  expect((await call('payBill', { id: changed.id })).status).toBe(409);
  const checks = await ok<{ accounts: { id: string }[] }>('paymentChecks');
  const id = checks.accounts[0]?.id;
  await ok('checkAccount', { id, check: { right: true, spokeTo: 'Pat' } });
  await ok('payBill', { id: changed.id });

  await ok('setAiStopped', { stopped: true });
  const r = await ok<{ lines: { said: string; job: string }[] }>('aiReceipts', { period: {} });
  expect(r.lines[0]).toMatchObject({ kind: 'decision', job: 'setAiStopped' });
  const zip = await raw('exportAiReceipts', { period: {} });
  expect(zip.status).toBe(200);
  createUser(ctx, { email: 'adam@x.example', name: 'Adam', password: 'a long password', role: 'admin' }); // prettier-ignore
  await ok('login', { email: 'adam@x.example', password: 'a long password' });
  expect((await call('aiReceipts', { period: {} })).status).toBe(403);
});
