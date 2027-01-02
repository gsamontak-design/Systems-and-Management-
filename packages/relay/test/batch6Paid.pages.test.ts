import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createContact,
  createInvoice,
  createQuote,
  documentCode,
  invoicePdf,
  issueInvoice,
  noteRelayCan,
  payPageUrl,
  publishDocumentPages,
  recordPayment,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  sendQuote,
  setDocumentPages,
  storePayDetails,
  voidInvoice,
} from '@sam/core';
import { makeCtx } from '../../core/test/helpers.js';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';

// The records here are from December 2026: on the real clock their dates would run out.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2027-01-02T00:00:00Z') });
});

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (st.reader) {
        const rows = st.all(...bindings) as Record<string, SqlValue>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

async function connected() {
  const ctx = makeCtx();
  const sql = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'GBP',
  });
  const res = await worker.fetch(
    new Request(`${RELAY}/v1/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    }),
    env,
  );
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  saveSettings(ctx, { publicBaseUrl: relayPublicBaseUrl(conn) });
  const fetchImpl = ((input: string, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  noteRelayCan(ctx, { can: ['checks', 'withdraw'] });
  return { ctx, fetchImpl, base: relayPublicBaseUrl(conn) };
}

describe('pages to check and to pay', () => {
  it('confirms real documents without naming the customer, and nothing else', async () => {
    const { ctx, fetchImpl, base } = await connected();
    storePayDetails(ctx, null, {
      banks: [{ currency: 'EUR', holder: 'Bloom <GmbH>', iban: 'DE89370400440532013000' }],
      upi: null,
      paypal: 'bloomflowers',
    });
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Annabel' });
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: ann.id,
        currency: 'EUR',
        lines: [{ name: 'Roses', quantity: 1, unitPrice: 20 }],
      }).id,
    );
    const q = createQuote(ctx, {
      title: 'Garden',
      contactId: ann.id,
      lines: [{ name: 'Hedge', quantity: 1, unitPrice: 5 }],
    });
    await sendQuote(ctx, { send: () => Promise.resolve({ providerMessageId: 'p' }) }, q.id);
    const { code } = documentCode(ctx, 'invoice', inv.id) ?? { code: '' };
    const get = async (path: string) => {
      const r = await fetchImpl(`${base}${path}`);
      return { status: r.status, text: await r.text() };
    };

    // Off until the owner switches it on.
    expect(await publishDocumentPages(ctx, fetchImpl)).toEqual({ pages: 0 });
    expect(payPageUrl(ctx, inv.id)).toBeNull();
    expect((await get(`/check/${code}`)).status).toBe(404);
    setDocumentPages(ctx, true);
    expect(await publishDocumentPages(ctx, fetchImpl)).toEqual({ pages: 3 });

    const real = await get(`/check/${code}`);
    expect(real.status).toBe(200);
    for (const t of ['Yes, this is from us', 'INV-1001', 'Open', '€20.00', '3000', 'hi@bloom.example']) {
      expect(real.text).toContain(t);
    } // prettier-ignore
    expect(real.text).not.toMatch(/Annabel|ann@mail|DE89/);
    const ask = (typed: string) =>
      fetchImpl(`${base}/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code: typed }).toString(),
      });
    // Typed over by hand: small letters, spaces, and O for 0.
    const typed = ` ${code
      .toLowerCase()
      .replace(/0/g, 'o')
      .replace(/1/g, 'l')
      .replace(/(.{5})/g, '$1 ')}`;
    expect(await (await ask(typed)).text()).toContain('Yes, this is from us');
    const wrong = await ask('0000-1111');
    expect(wrong.status).toBe(404);
    expect(await wrong.text()).toContain('We can’t confirm this');
    expect((await get('/check')).text).toContain('Type the code');
    const quote = await get(`/check/${documentCode(ctx, 'quote', q.id)?.code ?? ''}`);
    expect(quote.text).toContain('Quote');

    const url = payPageUrl(ctx, inv.id) ?? '';
    const pay = await (await fetchImpl(url)).text();
    expect(pay).toContain('Bloom &lt;GmbH&gt;');
    expect(pay).toContain('No card fee');
    expect(pay).toContain('<svg');
    expect(pay).toContain('https://paypal.me/bloomflowers/20EUR');
    expect(pay).not.toMatch(/I paid|I have paid/);
    // The printed code does not open the page to pay on, nor the other way round.
    expect((await get(`/pay/${'A'.repeat(43)}`)).status).toBe(404);
    expect((await get(`/check/${url.split('/pay/')[1]?.slice(0, 40) ?? ''}`)).status).toBe(404);
    expect(invoicePdf(ctx, inv.id).bytes.length).toBeGreaterThan(1000);

    recordPayment(ctx, inv.id, { amount: 20, method: 'bank_transfer' });
    await publishDocumentPages(ctx, fetchImpl);
    expect((await get(`/check/${code}`)).text).toContain('Paid');
    expect(await (await fetchImpl(url)).text()).toContain('This invoice is paid');

    // Switched off, everything is gone at once.
    setDocumentPages(ctx, false);
    await publishDocumentPages(ctx, fetchImpl);
    expect((await get(`/check/${code}`)).status).toBe(404);
  });

  it('says a cancelled invoice is cancelled, and sends nothing twice', async () => {
    const { ctx, fetchImpl, base } = await connected();
    setDocumentPages(ctx, true);
    const c = createContact(ctx, { email: 'b@mail.example' });
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: c.id, lines: [{ name: 'A', quantity: 1, unitPrice: 1 }] }).id,
    );
    voidInvoice(ctx, inv.id);
    let puts = 0;
    const counted = ((u: string, i?: RequestInit) => {
      puts++;
      return fetchImpl(u, i);
    }) as typeof fetch;
    await publishDocumentPages(ctx, counted);
    await publishDocumentPages(ctx, counted);
    expect(puts).toBe(1);
    const page = await fetchImpl(
      `${base}/check/${documentCode(ctx, 'invoice', inv.id)?.code ?? ''}`,
    );
    expect(await page.text()).toContain('Cancelled');
    expect(await (await fetchImpl(payPageUrl(ctx, inv.id) ?? '')).text()).toContain(
      'was cancelled',
    );
  });

  it('copes with a relay that is older or refuses', async () => {
    const { ctx, fetchImpl } = await connected();
    setDocumentPages(ctx, true);
    const c = createContact(ctx, { email: 'b@mail.example' });
    issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: c.id, lines: [{ name: 'A', quantity: 1, unitPrice: 1 }] }).id,
    );
    const answer = (status: number) => () => Promise.resolve(new Response('', { status }));
    await expect(publishDocumentPages(ctx, answer(404))).rejects.toThrow('older version');
    await expect(publishDocumentPages(ctx, answer(500))).rejects.toThrow('did not take');
    noteRelayCan(ctx, { can: ['files'] });
    expect(await publishDocumentPages(ctx, fetchImpl)).toEqual({ pages: 0 });
  });
});
