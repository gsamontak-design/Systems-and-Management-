import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@sam/core';
import {
  cancelSignature,
  checkSignature,
  createContact,
  createQuote,
  createWrittenContract,
  findSigned,
  getQuote,
  getWrittenContract,
  listNotifications,
  listSignatures,
  publishSignatures,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  requestSignature,
  saveRelayConnection,
  saveSettings,
  sendSignatureMail,
  sha256,
  signatureFile,
  updateWrittenContract,
  type OutgoingEmail,
} from '@sam/core';
import { SIGN_INFO } from '../src/signing.js';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx } from '../../core/test/helpers.js';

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

// The relay's own clock says the same as the test's.
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T00:00:00Z') }));
afterEach(() => vi.useRealTimers());

async function connected() {
  const ctx = makeCtx();
  const sql = memorySql();
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: {
      idFromName: (n) => n,
      get: () => ({ fetch: (r) => site.fetch(r) }),
    },
  };
  const site = new RelaySite({ storage: { sql } });
  saveSettings(ctx, {
    businessName: 'Bloom & Co',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'GBP',
    timezone: 'Asia/Kolkata',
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
  const mails: OutgoingEmail[] = [];
  const transport: core.EmailTransport = {
    send: (m) => {
      mails.push(m);
      return Promise.resolve({ providerMessageId: `p${String(mails.length)}` });
    },
  };
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const post = async (url: string, fields: Record<string, string>) => {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.7',
        'user-agent': 'Test Browser 1.0',
      },
      body: new URLSearchParams(fields).toString(),
    });
    return { status: r.status, text: await r.text() };
  };
  const get = async (url: string) => {
    const r = await fetchImpl(url);
    return { status: r.status, text: await r.text() };
  };
  const linkIn = (m: OutgoingEmail | undefined) =>
    /https:\/\/relay\.example\/s\/[\w-]+\/sign\/[\w-]+/.exec(m?.text ?? '')?.[0] ?? '';
  /** Collects, then sends the codes and copies, like the background job. */
  const sync = async () => {
    await pullRelay(ctx, fetchImpl);
    return sendSignatureMail(ctx, transport, fetchImpl);
  };
  const newCode = async (url: string) => {
    await post(url, { do: 'code' });
    await sync();
    return /code is (\d{6})/.exec(mails.at(-1)?.text ?? '')?.[1] ?? '';
  };
  return {
    ctx,
    sql,
    conn,
    fetchImpl,
    transport,
    mails,
    ann,
    get,
    post,
    linkIn,
    sync,
    newCode,
    quote: () =>
      createQuote(ctx, {
        title: 'Garden <1>',
        contactId: ann.id,
        lines: [{ name: 'Design', quantity: 1, unitPrice: 1000 }],
      }),
  };
}
type Setup = Awaited<ReturnType<typeof connected>>;
const SIGN = { do: 'sign', name: 'Ann Lee', agreed: 'yes' };

async function sentQuote(s: Setup) {
  const q = s.quote();
  const r = await requestSignature(s.ctx, s.transport, { quoteId: q.id }, s.fetchImpl);
  return { q, r, url: s.linkIn(s.mails.at(-1)) };
}

describe('signing a quote through the relay', () => {
  it('sends the exact file, checks a code, and keeps a sealed certificate', async () => {
    expect(SIGN_INFO).toBe(core.SIGN_INFO);
    const s = await connected();
    const { q, r, url } = await sentQuote(s);
    expect(getQuote(s.ctx, q.id).status).toBe('sent');
    expect(s.mails[0]?.text).toContain('Read and sign the quote');
    // The relay can't read what it keeps.
    expect(JSON.stringify(s.sql.exec('SELECT * FROM signing').toArray())).not.toContain('Garden');

    const page = await s.get(url);
    expect(page.status).toBe(200);
    for (const words of [
      'Bloom &amp; Co',
      'Quote Q-1001: Garden &lt;1&gt;',
      'a***@mail.example',
      'not a qualified one',
      core.SIGN_AGREEMENT,
      r.sha256,
    ]) {
      expect(page.text).toContain(words);
    }
    const doc = await s.fetchImpl(`${url}/document`);
    expect(doc.headers.get('content-type')).toBe('application/pdf');
    const bytes = Buffer.from(await doc.arrayBuffer());
    expect(sha256(bytes)).toBe(r.sha256);
    expect(bytes.equals(signatureFile(s.ctx, r.id, 'document').bytes)).toBe(true);

    // Not without a code, a name and the tick.
    expect((await s.post(url, { ...SIGN, code: '123456' })).text).toContain('Email me a code');
    expect((await s.post(url, { do: 'sign', name: 'Ann', code: '123456' })).status).toBe(400);
    const code = await s.newCode(url);
    expect(code).toMatch(/^\d{6}$/);
    expect(s.mails.at(-1)?.to).toBe('ann@mail.example');
    const wrong = code === '000000' ? '000001' : '000000';
    const no = await s.post(url, { ...SIGN, code: wrong, drawn: '1,2 3,4' });
    expect(no.status).toBe(400);
    expect(no.text).toContain('not the code from the newest email');
    expect(no.text).toContain('value="Ann Lee"');
    expect(no.text).toContain('value="1,2 3,4"');

    const yes = await s.post(url, {
      ...SIGN,
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      drawn: '10,20 30,40;50,60',
    });
    expect(yes.text).toContain('Thank you, Ann Lee');
    expect((await s.get(url)).text).toContain('This document is signed');
    expect((await s.post(url, { ...SIGN, code })).text).toContain('This document is signed');
    expect((await s.fetchImpl(`${url}/document`)).status).toBe(404);
    expect(await s.sync()).toEqual({ codes: 0, copies: 1 });
    expect(await s.sync()).toEqual({ codes: 0, copies: 0 });

    expect(getQuote(s.ctx, q.id)).toMatchObject({ status: 'accepted', decidedBy: 'Ann Lee' });
    const [signed] = listSignatures(s.ctx, { quoteId: q.id });
    expect(signed).toMatchObject({
      status: 'signed',
      evidence: {
        name: 'Ann Lee',
        email: 'ann@mail.example',
        method: 'drawn',
        ip: '203.0.113.7',
        browser: 'Test Browser 1.0',
        timeZone: 'Asia/Kolkata',
        sha256: r.sha256,
      },
    });
    const copy = s.mails.at(-1);
    expect(copy?.attachments?.map((a) => a.filename)).toEqual([
      'Q-1001.pdf',
      'Q-1001 certificate.pdf',
    ]);
    expect(checkSignature(s.ctx, r.id)).toEqual({ result: 'ok', documentOk: true });
    expect(findSigned(s.ctx, sha256(bytes))?.id).toBe(r.id);
    expect(findSigned(s.ctx, sha256('something else'))).toBeNull();
    expect(listNotifications(s.ctx, 'me').items.map((n) => n.text)).toContain(
      'Ann signed Quote Q-1001: Garden <1>',
    );
    // The page's twin on the relay takes the news and forgets the document.
    expect(await publishSignatures(s.ctx, s.fetchImpl)).toEqual({ pages: 1 });
    expect((await s.get(url)).text).toContain('This document is signed');
  });

  it('stops after five wrong codes, until a new one is sent', async () => {
    const s = await connected();
    const { url } = await sentQuote(s);
    const code = await s.newCode(url);
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i += 1) await s.post(url, { ...SIGN, code: wrong });
    expect((await s.post(url, { ...SIGN, code })).text).toContain('doesn’t work any more');
    const next = await s.newCode(url);
    expect((await s.post(url, { ...SIGN, code: next })).text).toContain('Thank you');
  });

  it('lets the customer decline, and the team withdraw or send again', async () => {
    const s = await connected();
    const { q, url } = await sentQuote(s);
    const said = await s.post(url, { do: 'decline', note: 'Too dear' });
    expect(said.text).toContain('you declined to sign');
    expect((await s.get(url)).text).toContain('was declined');
    await s.sync();
    expect(getQuote(s.ctx, q.id)).toMatchObject({ status: 'declined', decisionNote: 'Too dear' });

    const c = createWrittenContract(s.ctx, {
      title: 'Care',
      contactId: s.ann.id,
      sections: [{ title: 'Work', body: 'For {{customer.name}}.' }],
    });
    const of = { writtenContractId: c.id };
    const first = await requestSignature(s.ctx, s.transport, of, s.fetchImpl);
    const old = s.linkIn(s.mails.at(-1));
    expect(getWrittenContract(s.ctx, c.id).status).toBe('sent');
    const second = await requestSignature(s.ctx, s.transport, of, s.fetchImpl);
    const now = s.linkIn(s.mails.at(-1));
    await publishSignatures(s.ctx, s.fetchImpl);
    expect((await s.get(old)).text).toContain('was withdrawn');
    expect((await s.get(now)).text).toContain('Read and sign');
    expect(() => cancelSignature(s.ctx, first.id)).toThrow('not waiting');
    expect(cancelSignature(s.ctx, second.id).status).toBe('cancelled');
    expect(getWrittenContract(s.ctx, c.id).status).toBe('draft');

    await requestSignature(s.ctx, s.transport, of, s.fetchImpl);
    const third = s.linkIn(s.mails.at(-1));
    await s.post(third, { do: 'decline' });
    await s.sync();
    expect(getWrittenContract(s.ctx, c.id).status).toBe('declined');
  });

  it('signs a contract, which then can never change', async () => {
    const s = await connected();
    const c = createWrittenContract(s.ctx, {
      title: 'Care',
      contactId: s.ann.id,
      sections: [{ title: 'Work', body: 'Weekly.' }],
    });
    await requestSignature(s.ctx, s.transport, { writtenContractId: c.id }, s.fetchImpl);
    const url = s.linkIn(s.mails.at(-1));
    const code = await s.newCode(url);
    await s.post(url, { ...SIGN, code });
    await s.sync();
    expect(getWrittenContract(s.ctx, c.id).status).toBe('signed');
    expect(() => updateWrittenContract(s.ctx, c.id, { title: 'Other' })).toThrow('is signed');
    expect(() =>
      s.ctx.db.prepare("UPDATE written_contracts SET title = 'x' WHERE id = ?").run(c.id),
    ).toThrow();
    await expect(
      requestSignature(s.ctx, s.transport, { writtenContractId: c.id }, s.fetchImpl),
    ).rejects.toThrow('already signed');
  });

  it('opens again, and tells the team, when what came back does not count', async () => {
    const s = await connected();
    const c = createWrittenContract(s.ctx, {
      title: 'Care',
      contactId: s.ann.id,
      sections: [{ title: 'Work', body: 'Weekly.' }],
    });
    await requestSignature(s.ctx, s.transport, { writtenContractId: c.id }, s.fetchImpl);
    const url = s.linkIn(s.mails.at(-1));
    const code = await s.newCode(url);
    await s.post(url, { ...SIGN, code, drawn: '1,2' });
    // Changed after the customer opened it, before the app collected the answer.
    updateWrittenContract(s.ctx, c.id, { sections: [{ title: 'Work', body: 'Daily.' }] });
    await s.sync();
    expect(getWrittenContract(s.ctx, c.id).status).toBe('draft');
    expect(listNotifications(s.ctx, 'me').items[0]?.text).toContain('it was not saved');
    await publishSignatures(s.ctx, s.fetchImpl);
    expect((await s.get(url)).text).toContain('was withdrawn');
  });
});

describe('the relay side on its own', () => {
  it('refuses bad links and bad uploads, and limits how often', async () => {
    const s = await connected();
    const { url } = await sentQuote(s);
    const wrong = `${url.slice(0, -10)}AAAAAAAAAA`;
    expect((await s.get(wrong)).status).toBe(404);
    expect((await s.fetchImpl(`${wrong}/document`)).status).toBe(404);
    expect((await s.post(wrong, SIGN)).status).toBe(404);
    const put = (path: string, body: string) =>
      s.fetchImpl(`${RELAY}/v1/sites/${s.conn.siteId}${path}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${s.conn.pullKey}` },
        body,
      });
    const id = 'a'.repeat(64);
    expect((await put('/signing', '{}')).status).toBe(400);
    expect((await put('/signing', '{"keep":["x"]}')).status).toBe(400);
    expect((await put(`/signing/${id}`, 'no')).status).toBe(400);
    expect((await put(`/signing/${id}`, '{"expiresAt":"2027-01-01","iv":"!"}')).status).toBe(400);
    expect((await put(`/signing/${id}`, 'x'.repeat(1_900_001))).status).toBe(413);
    let last = { status: 0, text: '' };
    for (let i = 0; i < 31; i += 1) last = await s.post(url, { do: 'nothing' });
    expect(last.status).toBe(429);
    // Expired on the relay too: nothing is kept, and nothing shows.
    s.ctx.db.prepare("UPDATE signature_requests SET status = 'cancelled'").run();
    expect(await (await put('/signing', JSON.stringify({ keep: [id] }))).json()).toEqual({
      missing: [id],
    });
    expect((await s.get(url)).status).toBe(404);
  });
});
