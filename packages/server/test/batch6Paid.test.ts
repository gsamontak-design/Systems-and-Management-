import { describe, expect, it } from 'vitest';
import { createContact, createInvoice, issueInvoice, saveSettings } from '@sam/core';
import { owner, teammate } from './kit.js';

describe('app API: getting paid', () => {
  it('changes the ways to pay with a password that is never written down', async () => {
    const { ok, call, ctx, base } = await owner();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const details = {
      banks: [{ currency: 'EUR', holder: 'Bloom', iban: 'DE89370400440532013000' }],
      upi: null,
      paypal: null,
    };
    expect((await call('savePayDetails', { password: 'nope-nope', details })).status).toBe(403);
    expect(
      ctx.db
        .prepare("SELECT count(*) FROM audit_log WHERE details LIKE '%nope-nope%'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(await ok('payDetails')).toMatchObject({ details: { banks: [] }, pagesOn: false });
    const viewer = await teammate(ctx, base, 'viewer');
    for (const op of ['payDetails', 'savePayDetails', 'setDocumentPages', 'tellPayChange']) {
      expect(await viewer(op, {})).toBe(403);
    }
    expect(await ok('setDocumentPages', { on: true })).toEqual({ live: false });
    expect((await call('tellPayChange', { invoiceIds: [] })).status).not.toBe(200);
    const c = createContact(ctx, { email: 'x@y.example' });
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: c.id, lines: [{ name: 'A', quantity: 1, unitPrice: 1 }] }).id,
    );
    expect(await ok('invoicePayWays', { id: inv.id })).toEqual({
      ways: [],
      page: null,
      check: null,
    });
  });

  it('reads a bank file and keeps its contents out of the log', async () => {
    const { ok, call, ctx, base } = await owner();
    const xml =
      '<Document><BkToCstmrStmt><Stmt><Ntry><Amt Ccy="EUR">5.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-12-01</Dt></BookgDt></Ntry></Stmt></BkToCstmrStmt></Document>';
    const file = { name: 'b.xml', data: Buffer.from(xml).toString('base64') };
    expect(await ok('addBankFile', file)).toMatchObject({ added: 1 });
    const logged = ctx.db
      .prepare("SELECT details FROM audit_log WHERE action = 'app.addBankFile'")
      .pluck()
      .get();
    expect(logged).toContain('[file contents]');
    const { waiting, files } = await ok<{ waiting: { id: string }[]; files: { id: string }[] }>(
      'bankFiles',
    );
    const id = waiting[0]?.id ?? '';
    expect((await call('recordBankLines', { lines: [{ lineId: id, parts: [{}] }] })).status).toBe(400); // prettier-ignore
    expect(await ok('recordBankLines', { lines: [{ lineId: id, parts: [] }] })).toMatchObject({
      recorded: 0,
    });
    await ok('setBankLineAside', { id });
    await ok('undoBankLine', { id });
    await ok('removeBankFile', { id: files[0]?.id });
    const viewer = await teammate(ctx, base, 'viewer');
    for (const op of ['bankFiles', 'addBankFile', 'recordBankLines', 'undoBankLine']) {
      expect(await viewer(op, {})).toBe(403);
    }
  });

  it('lets only the owner open the withdrawal page, and staff see what came in', async () => {
    const { ok, ctx, base } = await owner();
    const settings = { kinds: ['order'], excluded: '', read: true };
    // No relay yet: kept, and online later.
    expect(await ok('saveWithdrawSettings', { settings })).toEqual({ live: false });
    expect(await ok('withdrawals')).toMatchObject({ url: null, relayReady: false, items: [] });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('withdrawals', {})).toBe(200);
    expect(await staff('saveWithdrawSettings', { settings })).toBe(403);
    expect(await staff('accounting', { program: 'sage' })).toBe(200);
    expect(await staff('contractIncome', {})).toBe(200);
  });
});
