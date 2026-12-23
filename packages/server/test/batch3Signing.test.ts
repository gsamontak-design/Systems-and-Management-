import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createContact,
  createDeal,
  createProduct,
  createUser,
  ensureDefaultPipeline,
  getContact,
  saveCommissionRule,
  saveDealSplit,
  saveRelayConnection,
  saveRole,
  setUserAccess,
  sha256,
  updateUser,
  type CommissionReport,
  type Ctx,
  type OutgoingEmail,
  type WrittenContractDetail,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { makeCtx } from '../../core/test/helpers.js';
import { ensureOwnerCtx } from '../../core/test/batch1Money.helpers.js';
import { owner, teammate, type Answer } from './kit.js';

// Whole flows over HTTP; other work on the computer can make them slow.
vi.setConfig({ testTimeout: 30_000 });

const PASSWORD = 'correct horse battery';
const relay = { url: 'https://relay.example', siteId: 'abcdefghijklmnop', pullKey: 'k'.repeat(43) };
const relayFetch = (() => Promise.resolve(Response.json({ missing: [] }))) as typeof fetch;
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function post(mails: OutgoingEmail[]) {
  return {
    send: (m: OutgoingEmail) => {
      mails.push(m);
      return Promise.resolve({ providerMessageId: `m${String(mails.length)}` });
    },
  };
}

/** Someone who sees only their own records. */
async function seller(ctx: Ctx, base: string, name: string) {
  const user = createUser(ctx, {
    name,
    email: `${name.toLowerCase()}@bloom.example`,
    password: PASSWORD,
    role: 'staff',
  });
  setUserAccess(ctx, user.id, { sees: 'own', team: null });
  let cookie = '';
  const call = async (op: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    return { status: res.status, body: (await res.json()) as Answer['body'] };
  };
  await call('login', { email: user.email, password: PASSWORD });
  return { user, call };
}

describe('contracts and signing in the app', () => {
  it('writes one from a template, sends it to sign, and withdraws it', async () => {
    const mails: OutgoingEmail[] = [];
    const { ok, raw, call, ctx, ids, base } = await owner({
      channels: { email: post(mails) },
      fetch: relayFetch,
    });
    const clause = await ok<{ id: string }>('saveClause', { clause: { title: 'A', body: 'B' } });
    const template = await ok<{ id: string }>('saveContractTemplate', {
      template: { name: 'Care', sections: [{ title: 'Work', body: 'For {{customer.name}}.' }] },
    });
    expect(await ok('contractTexts')).toMatchObject({
      clauses: [{ title: 'A' }],
      templates: [{ name: 'Care' }],
    });
    const w = await ok<WrittenContractDetail>('createWrittenContract', {
      contract: { templateId: template.id, contactId: ids.ann },
    });
    await ok('updateWrittenContract', { id: w.id, patch: { startsOn: '2027-01-01' } });
    expect(await ok('writtenContract', { id: w.id })).toMatchObject({ startsOn: '2027-01-01' });
    expect(await ok('writtenContracts', { contactId: ids.ann })).toHaveLength(1);
    const pdf = await raw('writtenContractPdf', { id: w.id });
    expect(pdf.headers.get('content-disposition')).toContain('C-1001.pdf');

    const of = { writtenContractId: w.id };
    expect(await ok('signatures', of)).toEqual({ requests: [], ready: false });
    expect((await call('sendToSign', of)).body.error?.message).toContain('Connect the website');
    saveRelayConnection(ctx, relay);
    const r = await ok<{ id: string; sha256: string }>('sendToSign', of);
    expect(mails[0]?.to).toBe(getContact(ctx, ids.ann ?? '').email);
    expect(await ok('signatures', of)).toMatchObject({
      ready: true,
      requests: [{ status: 'waiting' }],
    });
    const file = await raw('signatureFile', { id: r.id, what: 'document' });
    expect(sha256(Buffer.from(await file.arrayBuffer()))).toBe(r.sha256);
    expect((await call('checkSignature', { id: r.id })).status).toBe(409);
    expect(await ok('findSigned', { fingerprint: r.sha256 })).toBeNull();
    expect((await call('deleteWrittenContract', { id: w.id })).status).toBe(409);
    expect(await ok('cancelSignature', { id: r.id })).toMatchObject({ status: 'cancelled' });
    expect((await call('sendToSign', { quoteId: 'gone' })).status).toBe(404);

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('writtenContracts')).toBe(200);
    expect(await viewer('sendToSign', of)).toBe(403);
    const kim = await seller(ctx, base, 'Kim');
    expect((await kim.call('writtenContract', { id: w.id })).status).toBe(404);
    expect((await kim.call('sendToSign', of)).status).toBe(404);
    expect((await kim.call('writtenContracts')).body.result).toEqual([]);

    await ok('deleteWrittenContract', { id: w.id });
    await ok('deleteContractTemplate', { id: template.id });
    await ok('deleteClause', { id: clause.id });
  });

  it('the background job sends codes that were asked for', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    saveRelayConnection(ctx, relay);
    const asked: string[] = [];
    const bg = createBackground(ctx, {
      model: null,
      chatModel: null,
      deps: {
        fetch: ((url: string) => {
          asked.push(new URL(url).pathname);
          return Promise.resolve(Response.json({ items: [], more: false, missing: [], ok: true }));
        }) as typeof fetch,
      },
    });
    stops.push(() => {
      bg.stop();
    });
    await bg.runJob('relay');
    expect(asked.some((p) => p.endsWith('/inbox'))).toBe(true);
    // Nothing to sign, so the relay is never asked about it.
    await bg.runJob('publish');
    expect(asked.some((p) => p.includes('/signing'))).toBe(false);
  });
});

describe('a quote from words', () => {
  it('needs the AI, and lists what there is to read', async () => {
    const { ok, call, ctx, ids } = await owner();
    expect((await call('quoteFromWords', { text: 'x' })).body.error?.message).toContain('local AI');
    expect(Array.isArray(await ok('quoteTexts', { contactId: ids.ann }))).toBe(true);

    const b = await owner({
      model: {
        name: 'fake',
        chat: () =>
          Promise.resolve({
            content: '{"title":"T","items":[{"said":"zebra lamp","product":null,"quantity":2}]}',
          } as never),
      },
    });
    createProduct(b.ctx, { name: 'Zebra lamp', unitPrice: 9 });
    expect(await b.ok('quoteFromWords', { text: 'Two of the zebra lamp please' })).toMatchObject({
      items: [{ quantity: 2, product: { name: 'Zebra lamp', unitPriceCents: 900 }, check: null }],
    });
    expect(ctx).not.toBe(b.ctx);
  });
});

describe('commission in the app', () => {
  it('shows people their own, and everyone’s only to who may see it', async () => {
    const { ok, raw, ctx, base } = await owner();
    const kim = await seller(ctx, base, 'Kim');
    const bob = await seller(ctx, base, 'Bob');
    const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won')?.id ?? '';
    const make = (name: string, ownerId: string) => {
      const contact = createContact(ctx, { firstName: 'Buyer', ownerId });
      return createDeal(ctx, {
        name,
        amount: 1000,
        contactId: contact.id,
        ownerId,
        stageId: won,
        closeDate: '2026-12-02',
      });
    };
    make('Kim’s deal', kim.user.id);
    const shared = make('Bob’s secret deal', bob.user.id);
    saveDealSplit(ctx, shared.id, [
      { userId: bob.user.id, percent: 60 },
      { userId: kim.user.id, percent: 40 },
    ]);
    const rule = saveCommissionRule(ctx, {
      name: 'All',
      basis: 'won_deals',
      percent: 10,
      startsOn: '2026-01-01',
      roleId: 'staff',
    });
    const range = { from: '2026-12', to: '2026-12' };
    const mine = async () =>
      (await kim.call('commission', range)).body.result as {
        report: CommissionReport;
        everyone: boolean;
      };
    const before = await mine();
    expect(before.everyone).toBe(false);
    expect(before.report.people.map((p) => [p.name, p.totalCents])).toEqual([['Kim', 14_000]]);
    expect(before.report.lines.map((l) => l.label).sort()).toEqual(['A shared sale', 'Kim’s deal']);
    expect((await kim.call('commissionSetup')).status).toBe(403);
    expect((await kim.call('saveCommissionRule', { rule: {} })).status).toBe(403);

    expect(await ok('setCommissionViewers', { userIds: [kim.user.id] })).toEqual([kim.user.id]);
    expect((await mine()).report.people).toHaveLength(2);
    const all = await ok<{ report: CommissionReport }>('commission', range);
    expect(all.report.lines.some((l) => l.label === 'Bob’s secret deal')).toBe(true);
    const csv = await raw('commissionCsv', range);
    expect(await csv.text()).toContain('Bob’s secret deal');

    expect(await ok('commissionSetup')).toMatchObject({ rules: [{ name: 'All', who: 'Staff' }] });
    await ok('saveCommissionRule', {
      id: rule.id,
      rule: { name: 'Two', basis: 'won_deals', percent: 1, startsOn: '2026-01-01' },
    });
    await ok('deleteCommissionRule', { id: rule.id });
    const role = saveRole(ctx, {
      name: 'Helper',
      permissions: ['write', 'send'],
      sees: 'all',
      hiddenFields: ['deal.amount'],
    });
    updateUser(ctx, kim.user.id, { role: role.id });
    expect((await kim.call('commission', range)).status).toBe(403);

    // Nor does a contract give the amount away.
    const deal = make('Kim’s other deal', kim.user.id);
    const send = async (body: string) => {
      const w = await ok<{ id: string }>('createWrittenContract', {
        contract: { title: 'T', sections: [{ title: 'Price', body }], dealId: deal.id },
      });
      const shown = JSON.stringify((await kim.call('writtenContract', { id: w.id })).body);
      expect(shown).not.toContain('1,000');
      return (await kim.call('sendToSign', { writtenContractId: w.id })).status;
    };
    expect(await send('It costs {{ deal.amount }}.')).toBe(403);
    expect(await send('It costs a lot.')).not.toBe(403);
  });
});
