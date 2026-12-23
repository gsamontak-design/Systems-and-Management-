import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  attachFile,
  collectPortalUploads,
  createContact,
  createDeal,
  createInvoice,
  createPlanLink,
  createPortalLink,
  createQuote,
  createTicket,
  getDealPlan,
  initWorkspace,
  issueInvoice,
  latestPortalNews,
  listFiles,
  listNotifications,
  portalUploads,
  publishPortal,
  publishPortalFiles,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  revokePortalLink,
  savePlanStep,
  saveRelayConnection,
  saveSettings,
  setPaymentLink,
  setPlanSharing,
  sharePortalFile,
  stopPlanLink,
  tickPlanStep,
} from '@sam/core';
import { MAX_PORTAL_UPLOADS, SiteStore, type SqlLike, type SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...Array<number>(60).fill(9)]);

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      const args = (bindings as (SqlValue | ArrayBuffer)[]).map((b) => {
        if (!(b instanceof ArrayBuffer)) return b;
        if (b.byteLength > 2 * 1024 * 1024) throw new Error('string or blob too big');
        return Buffer.from(b);
      });
      if (!st.reader) {
        st.run(...args);
        return { toArray: () => [] };
      }
      const rows = (st.all(...args) as Record<string, string | number | null | Buffer>[]).map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v]),
        ),
      );
      return { toArray: () => rows as Record<string, SqlValue>[] };
    },
  };
}

/** A workspace connected to a relay, with what the relay's database holds in reach. */
async function connected() {
  const sql = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => site.fetch(r) }) },
  };
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const res = await fetchImpl(`${RELAY}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const keys = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, ...keys });
  const base = relayPublicBaseUrl(conn);
  const own = (path: string, init: RequestInit = {}) =>
    fetchImpl(`${RELAY}/v1/sites/${keys.siteId}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${keys.pullKey}`, ...(init.headers as object) },
    });
  const ws = initWorkspace(tempDir('portal relay'), { name: 'T' });
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
  const bo = createContact(ctx, { firstName: 'Bo', email: 'bo@mail.example' });
  const link = (contactId: string) =>
    (createPortalLink(ctx, contactId, { days: 365 }).url ?? '').slice(base.length);
  const page = async (path: string) => {
    const r = await fetchImpl(`${base}${path}`);
    return { status: r.status, headers: r.headers, text: await r.text() };
  };
  const form = async (path: string, fields: Record<string, string | File>) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    const plain = Object.values(fields).every((v) => typeof v === 'string');
    const r = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      body: plain ? new URLSearchParams(fields as Record<string, string>) : body,
    });
    return { status: r.status, text: await r.text() };
  };
  const publish = async () => {
    await publishPortalFiles(ctx, ws, fetchImpl);
    return publishPortal(ctx, fetchImpl);
  };
  return { ctx, ws, sql, fetchImpl, base, own, ann, bo, link, page, form, publish };
}

const file = (name = 'my photo.exe', bytes: Uint8Array<ArrayBuffer> = PNG) =>
  new File([bytes], name);

describe('quotes and invoices in the portal', () => {
  it('shows a customer their own, with a way to accept and pay, and nobody else’s', async () => {
    const r = await connected();
    saveSettings(r.ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      defaultCurrency: 'GBP',
      publicBaseUrl: r.base,
    });
    const lines = [{ name: 'Roses <b>', description: 'Red', quantity: 2, unitPrice: 50 }];
    const quote = (contactId: string, title: string) => {
      const q = createQuote(r.ctx, { contactId, title, lines });
      r.ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q.id);
      return q;
    };
    const mine = quote(r.ann.id, 'Wedding');
    const theirs = quote(r.bo.id, 'Secret party');
    createQuote(r.ctx, { contactId: r.ann.id, title: 'Still a draft', lines });
    const inv = issueInvoice(r.ctx, createInvoice(r.ctx, { contactId: r.ann.id, lines }).id);
    const unpaid = issueInvoice(r.ctx, createInvoice(r.ctx, { contactId: r.ann.id, lines }).id);
    const boInv = issueInvoice(r.ctx, createInvoice(r.ctx, { contactId: r.bo.id, lines }).id);
    const pay = 'https://buy.stripe.example/pay';
    setPaymentLink(r.ctx, inv.id, { id: 'pl_1', url: pay, cents: inv.balanceCents });
    setPaymentLink(r.ctx, unpaid.id, { id: 'pl_2', url: `${pay}2`, cents: 1 });
    const a = r.link(r.ann.id);
    const b = r.link(r.bo.id);
    expect(await r.publish()).toEqual({ links: 2 });

    const { text } = await r.page(a);
    expect(text).toContain('here are your requests, quotes and invoices');
    expect(text).toContain('Wedding');
    expect(text).toContain('Waiting for your answer');
    expect(text).toMatch(/href="https:\/\/relay\.example\/s\/[\w-]+\/q\//);
    expect(text).toContain(`href="${pay}"`);
    expect(text).not.toContain(`${pay}2`); // It asks for another amount than is owed.
    expect(text).toContain('To pay, use the details in the invoice or ask us.');
    expect(text).not.toContain('Secret party');
    expect(text).not.toContain('Still a draft');

    const doc = await r.page(`${a}/doc/${mine.id}`);
    expect(doc.status).toBe(200);
    expect(doc.text).toContain('Roses &lt;b&gt;');
    expect(doc.text).toContain('£100.00');
    expect(doc.headers.get('content-security-policy')).toContain('sandbox allow-forms');
    expect((await r.page(`${a}/doc/${inv.id}`)).text).toContain('Still to pay');

    // Someone else's document can't be reached from Ann's link, whatever id is typed.
    for (const id of [theirs.id, boInv.id, 'nope']) {
      expect((await r.page(`${a}/doc/${id}`)).status).toBe(404);
    }
    expect((await r.page(`${b}/doc/${theirs.id}`)).status).toBe(200);
    expect((await r.page(`/portal/${'x'.repeat(43)}/doc/${theirs.id}`)).status).toBe(404);
    // The relay itself holds nothing it can read.
    const kept = JSON.stringify(r.sql.exec('SELECT * FROM portal').toArray());
    expect(kept).not.toContain('Wedding');
    expect(kept).not.toContain(a.split('/').at(-1) ?? '');
  });

  it('sends many big pages in parts, and says so when the relay is too old for that', async () => {
    const r = await connected();
    let long = '';
    for (let i = 0; i < 24; i++) {
      const c = createContact(r.ctx, { email: `c${String(i)}@mail.example` });
      // The first one has more than fits on a page: their oldest requests are left out.
      for (let n = 0; n < (i === 0 ? 50 : 26); n++) {
        createTicket(r.ctx, { subject: `T${String(n)}`, body: 'z'.repeat(4900), contactId: c.id });
      }
      if (i === 0) long = r.link(c.id);
      else r.link(c.id);
    }
    const sent: { add?: boolean; entries: { ct: string }[] }[] = [];
    const spy = ((url: string, init?: RequestInit) => {
      sent.push(JSON.parse(init?.body as string) as (typeof sent)[number]);
      return r.fetchImpl(url, init);
    }) as typeof fetch;
    expect(await publishPortal(r.ctx, spy)).toEqual({ links: 24 });
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.map((s) => s.add)).toEqual([undefined, ...sent.slice(1).map(() => true)]);
    expect(sent.flatMap((s) => s.entries).every((e) => e.ct.length <= 200_000)).toBe(true);
    expect(r.sql.exec('SELECT id FROM portal').toArray()).toHaveLength(24);
    const { text } = await r.page(long);
    expect(text).toContain('Some older things are not shown here');
    expect(text).toContain('T49');
    expect(text).not.toContain('T3 ');
    const old = (() => Promise.resolve(Response.json({ ok: true, entries: 1 }))) as typeof fetch;
    await expect(publishPortal(r.ctx, old)).rejects.toThrow('older version');
  });
});

describe('files in the portal', () => {
  it('lets a customer download only what is shared with them, encrypted on the relay', async () => {
    const r = await connected();
    const add = (contactId: string, name: string) =>
      attachFile(r.ctx, r.ws, {
        recordType: 'contact',
        recordId: contactId,
        name,
        data: Buffer.from(`inside ${name}`).toString('base64'),
      });
    const mine = add(r.ann.id, 'plan.html');
    const hidden = add(r.ann.id, 'internal.txt');
    const theirs = add(r.bo.id, 'bo.txt');
    const a = r.link(r.ann.id);
    r.link(r.bo.id);
    await publishPortalFiles(r.ctx, r.ws, () => {
      throw new Error('nothing is sent before the first share');
    });
    sharePortalFile(r.ctx, mine.id, true, null);
    sharePortalFile(r.ctx, theirs.id, true, null);
    await publishPortal(r.ctx, r.fetchImpl);
    expect((await r.page(`${a}/file/${mine.id}`)).status).toBe(503); // Not there yet.
    await r.publish();

    const { text } = await r.page(a);
    expect(text).toContain('plan.html');
    expect(text).not.toContain('internal.txt');
    expect(text).not.toContain('bo.txt');
    const got = await r.page(`${a}/file/${mine.id}`);
    expect(got.text).toBe('inside plan.html');
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(got.headers.get('content-disposition')).toMatch(/^attachment/);
    for (const id of [hidden.id, theirs.id]) {
      expect((await r.page(`${a}/file/${id}`)).status).toBe(404);
    }
    expect((await r.page(`/portal/${'x'.repeat(43)}/file/${mine.id}`)).status).toBe(404);

    // Stopping it takes the file off the page and off the relay.
    sharePortalFile(r.ctx, mine.id, false, null);
    sharePortalFile(r.ctx, theirs.id, false, null);
    await r.publish();
    expect((await r.page(`${a}/file/${mine.id}`)).status).toBe(404);
    expect(r.sql.exec('SELECT * FROM portal_files').toArray()).toEqual([]);
    expect(r.sql.exec('SELECT * FROM document_parts').toArray()).toEqual([]);

    const old = (() => Promise.resolve(Response.json({}, { status: 404 }))) as typeof fetch;
    sharePortalFile(r.ctx, mine.id, true, null);
    await expect(publishPortalFiles(r.ctx, r.ws, old)).rejects.toThrow('older version');
  });

  it('takes files from customers: checked, sealed, collected once, on their ticket', async () => {
    const r = await connected();
    const t = createTicket(r.ctx, { subject: 'Broken vase', contactId: r.ann.id });
    const other = createTicket(r.ctx, { subject: 'Bo’s', contactId: r.bo.id });
    const a = r.link(r.ann.id);
    await r.publish();
    expect((await r.page(a)).text).toContain('<option value="');
    const send = (fields: Record<string, string | File>) => r.form(`${a}/file`, fields);
    expect((await send({ ticket: '1' })).status).toBe(400);
    expect((await send({ file: new File([], 'empty.png') })).status).toBe(400);
    expect((await send({ file: file('a.png', new Uint8Array([60, 104, 49])) })).status).toBe(415);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    expect((await send({ file: file('big.png', big) })).status).toBe(413);
    expect((await r.form(`/portal/${'x'.repeat(43)}/file`, { file: file() })).status).toBe(404);
    expect((await send({ file: file(), ticket: String(t.number) })).status).toBe(200);
    // Another customer's ticket number is ignored: the file is Ann's own.
    expect((await send({ file: file('two.png'), ticket: String(other.number) })).status).toBe(200);

    const raw = JSON.stringify(r.sql.exec('SELECT * FROM inbox').toArray());
    expect(raw).not.toContain('my photo');
    const before = latestPortalNews(r.ctx);
    expect(await pullRelay(r.ctx, r.fetchImpl)).toEqual({ saved: 2, rejected: [] });
    expect(portalUploads(r.ctx, r.ann.id).map((u) => u.status)).toEqual(['waiting', 'waiting']);
    await r.publish();
    expect((await r.page(a)).text).toContain('on its way');
    expect(await collectPortalUploads(r.ctx, r.ws, r.fetchImpl)).toEqual({ saved: 2, refused: 0 });
    expect(await collectPortalUploads(r.ctx, r.ws, r.fetchImpl)).toEqual({ saved: 0, refused: 0 });
    expect(listFiles(r.ctx, 'ticket', t.id).map((f) => f.name)).toEqual(['my photo.png']);
    expect(listFiles(r.ctx, 'contact', r.ann.id).map((f) => f.name)).toEqual(['two.png']);
    expect(listFiles(r.ctx, 'ticket', other.id)).toEqual([]);
    expect(latestPortalNews(r.ctx)).not.toBe(before);
    expect(r.sql.exec('SELECT * FROM portal_uploads').toArray()).toEqual([]);
    expect(r.sql.exec('SELECT * FROM document_parts').toArray()).toEqual([]);
    expect(listNotifications(r.ctx, 'u1').items.map((n) => n.text)).toContain(
      'Ann sent the file “my photo.png” from their page',
    );

    // One that has gone from the relay is marked, not tried for ever.
    await send({ file: file('three.png') });
    r.sql.exec('DELETE FROM portal_uploads');
    await pullRelay(r.ctx, r.fetchImpl);
    expect(await collectPortalUploads(r.ctx, r.ws, r.fetchImpl)).toEqual({ saved: 0, refused: 1 });
    await r.publish();
    expect((await r.page(a)).text).toContain('could not be used');
  });

  it('keeps few uploads, and none for longer than a month', async () => {
    const r = await connected();
    const store = new SiteStore(r.sql);
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    for (let i = 0; i < MAX_PORTAL_UPLOADS; i++) {
      expect(store.addPortalUpload(`f${String(i)}`, PNG.buffer, day(1))).toBe(true);
    }
    expect(store.addPortalUpload('more', PNG.buffer, day(2))).toBe(false);
    expect(store.addPortalUpload('later', PNG.buffer, day(40))).toBe(true);
    expect(r.sql.exec('SELECT id FROM portal_uploads').toArray()).toEqual([{ id: 'later' }]);
    expect((await r.own('/portal/uploads/nope')).status).toBe(404);
    // Only the app, with its key, gets at them.
    expect((await r.fetchImpl(`${r.base}/portal/uploads/later`)).status).toBe(404);
    const bad = await r.own('/portal/files', { method: 'PUT', body: '{"links":[{"id":"x"}]}' });
    expect(bad.status).toBe(400);
  });
});

describe('a plan shared with the buyer', () => {
  it('works in the portal and by its own link; the buyer ticks only their steps', async () => {
    const r = await connected();
    const deal = createDeal(r.ctx, { name: 'Ann (haggles a lot)', contactId: r.ann.id });
    const step = (title: string, who: 'us' | 'buyer', dueOn: string | null = null) =>
      savePlanStep(r.ctx, deal.id, { title, who, dueOn }).steps.find((s) => s.title === title)
        ?.id ?? '';
    const ours = step('Send the samples', 'us', '2026-12-10');
    const yours = step('Choose <colours>', 'buyer', '2026-12-12');
    const a = r.link(r.ann.id);
    const b = r.link(r.bo.id);
    await r.publish();
    expect((await r.page(a)).text).not.toContain('Choose');

    setPlanSharing(r.ctx, deal.id, { inPortal: true, title: 'Your wedding' });
    const own = (createPlanLink(r.ctx, deal.id, 365).link?.url ?? '').slice(r.base.length);
    await r.publish();
    for (const path of [a, own]) {
      const { text } = await r.page(path);
      expect(text).toContain('Your wedding');
      expect(text).toContain('Choose &lt;colours&gt;');
      expect(text).toContain('You, by 12 Dec 2026');
      expect(text).toContain('Bloom, by 10 Dec 2026');
      expect(text).not.toContain('haggles');
    }
    expect((await r.page(own)).text).not.toContain('Ask something new');
    expect((await r.page(b)).text).not.toContain('Your wedding');

    const tick = (path: string, id: string, done = 'yes') =>
      r.form(`${path}/step`, { step: id, done });
    expect((await tick(own, ours)).status).toBe(400);
    expect((await tick(b, yours)).status).toBe(400);
    expect((await r.form(`${own}/new`, { subject: 'x', text: 'y' })).status).toBe(400);
    expect((await r.form(`${own}/file`, { file: file() })).status).toBe(403);
    expect((await tick(own, yours)).status).toBe(200);
    expect((await pullRelay(r.ctx, r.fetchImpl)).rejected).toEqual([]);
    const seen = () => getDealPlan(r.ctx, deal.id).steps.find((s) => s.id === yours);
    expect(seen()).toMatchObject({ doneBy: 'The buyer' });
    expect(listNotifications(r.ctx, 'u1').items[0]?.text).toBe(
      'Ann marked “Choose <colours>” as done in the plan for “Ann (haggles a lot)”',
    );
    await r.publish();
    expect((await r.page(a)).text).toContain('1 of 2 steps done');
    await tick(a, yours, 'no');
    await pullRelay(r.ctx, r.fetchImpl);
    expect(seen()?.doneAt).toBeNull();

    // The app checks it all again: a tick that was on its way when sharing stopped is refused.
    await tick(own, yours);
    tickPlanStep(r.ctx, deal.id, ours, true, 'Sam');
    stopPlanLink(r.ctx, deal.id);
    expect((await pullRelay(r.ctx, r.fetchImpl)).rejected).toHaveLength(1);
    await r.publish();
    expect((await r.page(own)).status).toBe(404);
    for (const l of r.ctx.db.prepare('SELECT id FROM portal_links').all() as { id: string }[]) {
      revokePortalLink(r.ctx, l.id);
    }
    await r.publish();
    expect((await r.page(a)).status).toBe(404);
  });

  it('says so when the relay is too old for a private link', async () => {
    const r = await connected();
    const deal = createDeal(r.ctx, { name: 'D', contactId: r.ann.id });
    createPlanLink(r.ctx, deal.id);
    const old = (() => Promise.resolve(Response.json({ ok: true }))) as typeof fetch;
    await expect(publishPortal(r.ctx, old)).rejects.toThrow("can't show plans by private link");
  });
});
