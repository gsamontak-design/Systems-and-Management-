import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addStatusUpdate,
  attachFile,
  companyTimeline,
  contactTimeline,
  createCompany,
  createContact,
  createDeal,
  createFileLink,
  createStatusService,
  createTicket,
  dealTimeline,
  deleteStatusIncident,
  deleteStatusService,
  eraseContact,
  exportContactData,
  fileLinkOpens,
  initWorkspace,
  listFileLinks,
  listNotifications,
  listStatusIncidents,
  listStatusServices,
  MAX_LIVE_FILE_LINKS,
  openStatusIncident,
  publishFileLinks,
  publishStatusPage,
  pullRelay,
  receiveFileOpen,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  sealFile,
  STATUS_HISTORY_DAYS,
  statusPageUrl,
  statusPageView,
  turnOffFileLink,
  updateStatusService,
} from '@sam/core';
import { openFile } from '../src/crypto.js';
import { SiteStore, type SqlLike, type SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

/** Cloudflare's SQL storage, with blobs as ArrayBuffers of at most 2 MB, like the real one. */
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

async function connected() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom <Florist>',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St, Springfield',
  });
  const sql = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${RELAY}${path}`, init), env);
  const res = await call('/v1/sites', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  const sent: string[] = [];
  const fetchImpl = ((input: string, init?: RequestInit) => {
    sent.push(input.replace(/^.*\/v1\/sites\/[^/]+/, '').slice(0, 11));
    return worker.fetch(new Request(input, init), env);
  }) as typeof fetch;
  const owner = (path: string, body: string | Uint8Array<ArrayBuffer>) =>
    call(`/v1/sites/${siteId}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${pullKey}` },
      body,
    });
  return { ctx, sql, call, owner, fetchImpl, sent, siteId, base: relayPublicBaseUrl(conn) };
}

const refused = (status: number, message: string) =>
  (() => Promise.resolve(Response.json({ error: { message } }, { status }))) as typeof fetch;

describe('the status page', () => {
  it('shows services and dated updates to anyone, and nothing internal', async () => {
    const { ctx, call, fetchImpl, sent, siteId } = await connected();
    const page = () => call(`/s/${siteId}/status`);
    expect((await page()).status).toBe(404);
    expect(await publishStatusPage(ctx, fetchImpl)).toEqual({ services: 0 });
    expect(sent).toEqual([]); // Nothing to show, so the relay isn't bothered.

    const shop = createStatusService(ctx, { name: 'Web <shop>', description: 'Orders' });
    createStatusService(ctx, { name: 'Phones', state: 'working' });
    await publishStatusPage(ctx, fetchImpl);
    const fine = await page();
    expect(fine.status).toBe(200);
    expect(fine.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await fine.text()).toContain('Everything is working.');

    const ann = createContact(ctx, { email: 'ann@secret.example', firstName: 'Annabel' });
    createTicket(ctx, { subject: 'Internal words', contactId: ann.id });
    const incident = openStatusIncident(ctx, {
      title: 'Checkout is slow',
      serviceId: shop.id,
      state: 'slow',
      message: 'We are looking <b>into</b> it.',
    });
    await publishStatusPage(ctx, fetchImpl);
    let html = await (await page()).text();
    expect(html).toContain('<strong>Web &lt;shop&gt;</strong>: Slow');
    expect(html).toContain('We are looking &lt;b&gt;into&lt;/b&gt; it.');
    expect(html).toContain('2026-12-03 00:00 UTC');
    expect(html).toContain('Happening now');
    for (const secret of ['Annabel', 'secret.example', 'Internal words', shop.id, incident.id]) {
      expect(html).not.toContain(secret);
    }
    ctx.advance(3_600_000);
    addStatusUpdate(ctx, incident.id, { message: 'All good again.', resolved: true });
    expect(listStatusServices(ctx).map((s) => s.state)).toEqual(['working', 'working']);
    await publishStatusPage(ctx, fetchImpl);
    html = await (await page()).text();
    expect(html).toContain('Solved recently');
    expect(html).toContain('solved 2026-12-03 01:00 UTC');
    expect(() => addStatusUpdate(ctx, incident.id, { message: 'x' })).toThrow(/solved/);

    // Old problems leave the page; taking everything off takes the page down.
    ctx.advance((STATUS_HISTORY_DAYS + 1) * 86_400_000);
    expect(statusPageView(ctx).incidents).toEqual([]);
    for (const s of listStatusServices(ctx)) deleteStatusService(ctx, s.id);
    expect(listStatusIncidents(ctx)).toEqual([]);
    await publishStatusPage(ctx, fetchImpl);
    expect((await page()).status).toBe(404);
    sent.length = 0;
    await publishStatusPage(ctx, fetchImpl);
    expect(sent).toEqual([]);
  });

  it('keeps a service down while another incident is open, and checks what is given', async () => {
    const { ctx, base } = await connected();
    expect(statusPageUrl(ctx)).toBe(`${base}/status`);
    const s = createStatusService(ctx, { name: 'Email' });
    const open = () =>
      openStatusIncident(ctx, { title: 'Down', serviceId: s.id, state: 'down', message: 'Oh no' });
    const [a, b] = [open(), open()];
    addStatusUpdate(ctx, a.id, { message: 'Better', state: 'slow' });
    addStatusUpdate(ctx, a.id, { message: 'Done', resolved: true });
    expect(listStatusServices(ctx)[0]?.state).toBe('slow');
    addStatusUpdate(ctx, b.id, { message: 'Done', resolved: true });
    expect(listStatusServices(ctx)[0]?.state).toBe('working');
    const all = openStatusIncident(ctx, { title: 'Power cut', state: 'down', message: 'Hm' });
    expect(all.serviceName).toBeNull();
    deleteStatusIncident(ctx, all.id);
    expect(updateStatusService(ctx, s.id, { name: 'Mail' }).name).toBe('Mail');
    expect(() => updateStatusService(ctx, 'nope', {})).toThrow(/not found/);
    expect(() => {
      deleteStatusIncident(ctx, all.id);
    }).toThrow(/not found/);
    for (let i = 1; i < 100; i++) createStatusService(ctx, { name: `S${String(i)}` });
    expect(() => createStatusService(ctx, { name: 'One more' })).toThrow(/at most 100/);
  });

  it('says when the relay is missing or refuses', async () => {
    const lone = makeCtx();
    expect(statusPageUrl(lone)).toBeNull();
    expect(statusPageView(lone).title).toBe('Service status');
    await expect(publishStatusPage(lone)).rejects.toThrow(/not connected/);
    const { ctx } = await connected();
    createStatusService(ctx, { name: 'Email' });
    await expect(publishStatusPage(ctx, refused(400, 'Odd'))).rejects.toThrow(/status page: Odd/);
    const broken = (() => Promise.resolve(new Response('x', { status: 502 }))) as typeof fetch;
    await expect(publishStatusPage(ctx, broken)).rejects.toThrow(/502/);
  });

  it('the relay keeps only the fields a status page may have', async () => {
    const { owner, call, siteId } = await connected();
    const at = '2026-12-03T00:00:00Z';
    const incident = { title: 'I', service: 'S', startedAt: at, resolvedAt: null, updates: [] };
    const good = {
      title: 'T',
      updatedAt: at,
      services: [{ name: 'S', description: null, state: 'down', note: 'private-note' }],
      incidents: [{ ...incident, startedAt: '2026-12-03 (<script>x</script>)', extra: 'private' }],
    };
    expect((await owner('/status', JSON.stringify(good))).status).toBe(200);
    const html = await (await call(`/s/${siteId}/status`)).text();
    expect(html).not.toContain('private');
    expect(html).not.toContain('<script');
    for (const bad of [
      '{',
      'null',
      '{}',
      JSON.stringify({ ...good, updatedAt: 'soon' }),
      JSON.stringify({ ...good, services: 'x' }),
      JSON.stringify({ ...good, services: [{ name: 'S', state: 'exploded' }] }),
      JSON.stringify({ ...good, incidents: [{ ...incident, startedAt: 'x' }] }),
      JSON.stringify({ ...good, incidents: [{ ...incident, resolvedAt: 'x' }] }),
      JSON.stringify({ ...good, incidents: [{ ...incident, updates: [{ message: '', at }] }] }),
    ]) {
      expect((await owner('/status', bad)).status).toBe(400);
    }
    expect((await owner('/status', 'x'.repeat(1024 * 1024 + 1))).status).toBe(413);
  });
});

describe('tracked documents', () => {
  // The relay reads the real clock; hold it at the test clock's start.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-03T00:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  function files() {
    return initWorkspace(tempDir('documents'), { name: 'Shop' });
  }
  const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString('base64');

  it('are sealed for the relay, opened by link, counted, and turned off', async () => {
    const { ctx, sql, call, fetchImpl, sent } = await connected();
    const ws = files();
    expect(await publishFileLinks(ctx, ws, fetchImpl)).toEqual({ links: 0 });
    expect(sent).toEqual([]);
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    // Bigger than one stored piece, so it is split up and put together again.
    const bytes = Buffer.alloc(2_500_000, 'Quote for Ann. ');
    const file = attachFile(ctx, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: "Ann's quote (1) é.pdf",
      data: b64(bytes),
    });
    const link = createFileLink(ctx, file.id, { days: 7 });
    const path = (link.url ?? '').slice(RELAY.length);
    const token = path.split('/').at(-1) ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await call(path)).status).toBe(404); // Not sent yet.
    await publishFileLinks(ctx, ws, fetchImpl);
    await publishFileLinks(ctx, ws, fetchImpl);
    expect(sent).toEqual(['/documents', '/documents/', '/documents']); // The file went once.

    // The relay holds neither the link's secret, nor the file or its name.
    const kept = Buffer.concat(
      sql
        .exec('SELECT bytes FROM document_parts ORDER BY n')
        .toArray()
        .map((r) => Buffer.from(r.bytes as unknown as ArrayBuffer)),
    );
    expect(kept.includes('Quote for Ann')).toBe(false);
    // Long enough not to turn up by chance in 2.5 MB of sealed bytes, as "pdf" did.
    expect(kept.includes("Ann's quote (1)")).toBe(false);
    expect(JSON.stringify(sql.exec('SELECT * FROM documents').toArray())).not.toContain(token);

    // Looking at the page (as link previews do) is not an open; pressing the button is.
    const page = await call(path);
    expect(await page.text()).toContain('Bloom &lt;Florist&gt; shared a document');
    const got = await call(path, { method: 'POST' });
    expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    expect(got.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''Ann%27s%20quote%20%281%29%20%C3%A9.pdf",
    );
    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 1, rejected: [] });
    expect(listFileLinks(ctx, file.id)[0]).toMatchObject({ opens: 1, live: true });
    expect(fileLinkOpens(ctx, link.id)).toHaveLength(1);
    expect(contactTimeline(ctx, ann.id).items[0]).toMatchObject({
      type: 'document.opened',
      properties: { name: "Ann's quote (1) é.pdf" },
    });
    expect(listNotifications(ctx, 'someone').items[0]?.text).toBe(
      "Ann opened the document “Ann's quote (1) é.pdf”",
    );
    // The same item collected twice counts once.
    const open = { id: createHash('sha256').update(token).digest('hex') };
    const again = { key: 'twice', at: ctx.now() };
    receiveFileOpen(ctx, open, again);
    receiveFileOpen(ctx, open, again);
    expect(listFileLinks(ctx, file.id)[0]?.opens).toBe(2);
    expect(() => {
      receiveFileOpen(ctx, { id: '0'.repeat(64) }, again);
    }).toThrow(/not found/);

    const off = turnOffFileLink(ctx, link.id);
    expect(turnOffFileLink(ctx, link.id).turnedOffAt).toBe(off.turnedOffAt);
    await publishFileLinks(ctx, ws, fetchImpl);
    expect((await call(path)).status).toBe(404);
    expect((await call(path, { method: 'POST' })).status).toBe(404);
    expect(sql.exec('SELECT * FROM document_parts').toArray()).toEqual([]);
    sent.length = 0;
    await publishFileLinks(ctx, ws, fetchImpl);
    expect(sent).toEqual([]);
  });

  it('stop working on their last day, even before the app says so', async () => {
    const { ctx, call, fetchImpl, siteId, owner } = await connected();
    const ws = files();
    const acme = createCompany(ctx, { name: 'Acme' });
    const file = attachFile(ctx, ws, {
      recordType: 'company',
      recordId: acme.id,
      name: 'a.txt',
      data: b64('hello'),
    });
    const link = createFileLink(ctx, file.id);
    expect(Date.parse(link.expiresAt) - ctx.now().getTime()).toBe(30 * 86_400_000);
    await publishFileLinks(ctx, ws, fetchImpl);
    const token = link.url?.split('/').at(-1) ?? '';
    const id = createHash('sha256').update(token).digest('hex');
    const past = JSON.stringify({ links: [{ id, expiresAt: '2020-01-01T00:00:00Z' }] });
    expect((await owner('/documents', past)).status).toBe(200);
    expect((await call(`/s/${siteId}/d/${token}`)).status).toBe(404);
    expect((await call(`/s/${siteId}/d/${token}`, { method: 'POST' })).status).toBe(404);
    ctx.advance(31 * 86_400_000);
    expect(listFileLinks(ctx, file.id)[0]?.live).toBe(false);
    expect(await publishFileLinks(ctx, ws, fetchImpl)).toEqual({ links: 0 });
  });

  it('record the open on the company, deal or ticket customer the file belongs to', async () => {
    const { ctx } = await connected();
    const ws = files();
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const deal = createDeal(ctx, { name: 'Shop', contactId: ann.id });
    const theirs = createTicket(ctx, { subject: 'A', contactId: ann.id });
    const nobodys = createTicket(ctx, { subject: 'B' });
    const open = (recordType: 'company' | 'deal' | 'ticket', recordId: string) => {
      const file = attachFile(ctx, ws, { recordType, recordId, name: 'a.txt', data: b64('x') });
      const token = createFileLink(ctx, file.id).url?.split('/').at(-1) ?? '';
      const id = createHash('sha256').update(token).digest('hex');
      receiveFileOpen(ctx, { id }, { key: recordId, at: ctx.now() });
      return listFileLinks(ctx, file.id)[0]?.opens;
    };
    const type = (page: { items: { type: string }[] }) => page.items[0]?.type;
    expect(open('company', acme.id)).toBe(1);
    expect(type(companyTimeline(ctx, acme.id))).toBe('document.opened');
    expect(open('deal', deal.id)).toBe(1);
    expect(type(dealTimeline(ctx, deal.id))).toBe('document.opened');
    expect(open('ticket', theirs.id)).toBe(1);
    expect(type(contactTimeline(ctx, ann.id))).toBe('document.opened');
    expect(open('ticket', nobodys.id)).toBe(1);

    // A privacy copy has the opens but not the secret; erasing removes the links.
    const copy = exportContactData(ctx, ann.id, ws).documentLinks as Record<string, unknown>[];
    expect(copy).toHaveLength(1);
    expect(copy[0]).not.toHaveProperty('token');
    eraseContact(ctx, ann.id, 'ann@mail.example', ws);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM file_links').get()).toEqual({ n: 3 });
  });

  it('have limits, and one missing file does not hold up the others', async () => {
    const { ctx, call, fetchImpl, sent } = await connected();
    const ws = files();
    const acme = createCompany(ctx, { name: 'Acme' });
    const add = () =>
      attachFile(ctx, ws, {
        recordType: 'company',
        recordId: acme.id,
        name: 'a.txt',
        data: b64('hello'),
      });
    const [lost, file] = [add(), add()];
    ctx.db
      .prepare("UPDATE files SET stored_as = 'gone_gone_gone_gone_gone' WHERE id = ?")
      .run(lost.id);
    createFileLink(ctx, lost.id);
    const link = createFileLink(ctx, file.id);
    await expect(publishFileLinks(ctx, ws, fetchImpl)).rejects.toThrow(/missing/);
    expect(sent).toHaveLength(2);
    expect((await call((link.url ?? '').slice(RELAY.length))).status).toBe(200);
    for (let i = 2; i < MAX_LIVE_FILE_LINKS; i++) createFileLink(ctx, file.id);
    expect(() => createFileLink(ctx, file.id)).toThrow(/Turn off one/);
    expect(() => createFileLink(ctx, file.id, { days: 0 })).toThrow(/Invalid/);
    expect(() => turnOffFileLink(ctx, 'nope')).toThrow(/not found/);
    await expect(publishFileLinks(ctx, ws, refused(400, 'No'))).rejects.toThrow(/documents: No/);
    const empty = (() => Promise.resolve(new Response('', { status: 500 }))) as typeof fetch;
    await expect(publishFileLinks(ctx, ws, empty)).rejects.toThrow(/500/);
    const lone = makeCtx();
    await expect(publishFileLinks(lone, ws)).rejects.toThrow(/not connected/);
  });

  it('the relay checks what it is sent', async () => {
    const { owner, call, siteId } = await connected();
    const id = 'a'.repeat(64);
    const on = JSON.stringify({ links: [{ id, expiresAt: '2030-01-01T00:00:00Z' }] });
    expect((await owner(`/documents/${id}`, 'x'.repeat(40))).status).toBe(404);
    expect((await owner('/documents', on)).status).toBe(200);
    expect((await owner(`/documents/${id}`, 'short')).status).toBe(400);
    const big = 10 * 1024 * 1024 + 5000;
    expect((await owner(`/documents/${id}`, new Uint8Array(big))).status).toBe(413);
    expect((await owner('/documents', '{')).status).toBe(400);
    expect((await owner('/documents', '{"links":[{"id":"x"}]}')).status).toBe(400);
    expect((await owner('/documents/zzz', 'x')).status).toBe(404);
    // Only the app may send files.
    expect((await call(`/v1/sites/${siteId}/documents`, { method: 'PUT', body: on })).status).toBe(
      401,
    );
    const store = new SiteStore(memorySql());
    expect(store.saveDocument(id, new ArrayBuffer(1))).toBe(false);
  });

  it('a wrong secret or a changed file opens nothing', async () => {
    const sealed = new Uint8Array(sealFile('right', 'a.txt', Buffer.from('hello')));
    expect(await openFile('wrong', sealed)).toBeNull();
    const file = await openFile('right', sealed);
    expect(file?.name).toBe('a.txt');
    expect(new TextDecoder().decode(file?.bytes)).toBe('hello');
    sealed[20] = (sealed[20] ?? 0) ^ 1;
    expect(await openFile('right', sealed)).toBeNull();
  });
});
