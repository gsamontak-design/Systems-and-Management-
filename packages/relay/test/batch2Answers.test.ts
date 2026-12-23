import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  answerChats,
  chatExtras,
  chatMessages,
  collectChatFiles,
  createArticle,
  createContact,
  initWorkspace,
  listChats,
  liveVisitors,
  publishChatAi,
  publishHelpCentre,
  pullRelay,
  pushChatReplies,
  readChatFile,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveAiAnswers,
  saveArticleVersion,
  saveRelayConnection,
  saveSettings,
  sendChatFile,
  setArticlePublished,
  updateArticle,
  type ChatModel,
} from '@sam/core';
import { toBase64 } from '../src/chatFiles.js';
import { pickLanguage, putRight, withinTypos } from '../src/helpWords.js';
import { LIVE_MS, MAX_CHAT_FILES, type SqlLike, type SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...Array<number>(60).fill(9)]);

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
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
    });
  const own = (path: string, init: RequestInit = {}) =>
    fetchImpl(`${RELAY}/v1/sites/${keys.siteId}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${keys.pullKey}`, ...(init.headers as object) },
    });
  const start = async (text = 'Hello') =>
    (await (await post('/chat', { text })).json()) as { chat: string; secret: string };
  const all = () =>
    JSON.stringify(
      ['inbox', 'chats', 'chat_out', 'chat_files', 'live'].flatMap((t) =>
        sql.exec(`SELECT * FROM ${t}`).toArray(),
      ),
    );
  return { ctx, sql, fetchImpl, base, post, own, start, all };
}

describe('files in chat, through the relay', () => {
  it('from a visitor: sealed on the relay, collected once, then gone', async () => {
    const r = await connected();
    const ws = initWorkspace(tempDir('relay files'), { name: 'T' });
    const { chat, secret } = await r.start();
    const send = (bytes: Uint8Array, name = 'my photo.exe', key = secret, to = chat) =>
      r.post(`/chat/${to}/file`, bytes, {
        'x-chat-secret': key,
        'x-file-name': encodeURIComponent(name),
      });
    expect((await send(PNG, 'a', 'wrong')).status).toBe(404);
    expect((await send(PNG, 'a', secret, 'nochat')).status).toBe(404);
    expect((await send(new TextEncoder().encode('<script>'), 'a.png')).status).toBe(415);
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    expect((await send(big)).status).toBe(413);
    expect((await send(PNG)).status).toBe(202);

    expect(r.all()).not.toContain('my photo');
    const kept = r.sql.exec('SELECT bytes FROM document_parts').toArray();
    expect(kept).toHaveLength(1);
    const raw = Buffer.from(kept[0]?.bytes as unknown as ArrayBuffer).toString('latin1');
    expect(raw).not.toContain(toBase64(PNG).slice(0, 40));

    await pullRelay(r.ctx, r.fetchImpl);
    expect(chatExtras(r.ctx, chat).files[0]).toMatchObject({ status: 'waiting' });
    expect(await collectChatFiles(r.ctx, ws, r.fetchImpl)).toEqual({ saved: 1, refused: 0 });
    const [file] = chatExtras(r.ctx, chat).files;
    expect(file).toMatchObject({ status: 'ready', name: 'my photo.png' });
    expect(new Uint8Array(readChatFile(r.ctx, ws, file?.id ?? '').bytes)).toEqual(PNG);
    expect(r.sql.exec('SELECT * FROM document_parts').toArray()).toEqual([]);
    expect(await collectChatFiles(r.ctx, ws, r.fetchImpl)).toEqual({ saved: 0, refused: 0 });
  });

  it('one that went missing or was swapped is refused, not kept', async () => {
    const r = await connected();
    const ws = initWorkspace(tempDir('relay files'), { name: 'T' });
    const { chat, secret } = await r.start();
    for (let i = 0; i < 2; i++)
      await r.post(`/chat/${chat}/file`, PNG, { 'x-chat-secret': secret });
    await pullRelay(r.ctx, r.fetchImpl);
    const ids = r.sql.exec('SELECT id FROM chat_files').toArray();
    await r.own(`/chat/files/${String(ids[0]?.id)}`, { method: 'DELETE' });
    r.sql.exec(
      'UPDATE document_parts SET bytes = ?',
      new TextEncoder().encode('{"v":1}').buffer as never,
    );
    expect(await collectChatFiles(r.ctx, ws, r.fetchImpl)).toEqual({ saved: 0, refused: 2 });
    expect(chatExtras(r.ctx, chat).files.map((f) => f.status)).toEqual(['refused', 'refused']);
  });

  it('to a visitor: only their browser can open it, and only as a download', async () => {
    const r = await connected();
    const ws = initWorkspace(tempDir('relay files'), { name: 'T' });
    const { chat, secret } = await r.start();
    await pullRelay(r.ctx, r.fetchImpl);
    sendChatFile(r.ctx, ws, chat, {
      name: "price list'.pdf",
      data: Buffer.from('%PDF-1.7 prices').toString('base64'),
    });
    // Without the workspace (outside the app) it waits.
    expect(await pushChatReplies(r.ctx, r.fetchImpl)).toEqual({ sent: 0, failed: 0 });
    expect(await pushChatReplies(r.ctx, r.fetchImpl, ws)).toEqual({ sent: 1, failed: 0 });
    const kept = r.sql.exec('SELECT bytes FROM document_parts').toArray();
    expect(Buffer.from(kept[0]?.bytes as unknown as ArrayBuffer).includes('PDF')).toBe(false);

    const get = (path: string, key = secret) =>
      r.fetchImpl(`${r.base}/chat/${chat}${path}`, { headers: { 'x-chat-secret': key } });
    const { replies } = (await (await get('')).json()) as {
      replies: { text: string; file?: { id: string; name: string } }[];
    };
    const file = replies[0]?.file;
    expect(file?.name).toBe("price list'.pdf");
    expect((await get(`/file/${file?.id ?? ''}`, 'wrong')).status).toBe(404);
    expect((await get('/file/nope')).status).toBe(404);
    const other = await r.start();
    const theirs = await r.fetchImpl(`${r.base}/chat/${other.chat}/file/${file?.id ?? ''}`, {
      headers: { 'x-chat-secret': other.secret },
    });
    expect(theirs.status).toBe(404);
    const res = await get(`/file/${file?.id ?? ''}`);
    expect(await res.text()).toBe('%PDF-1.7 prices');
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('has a limit on how many wait, and on who may put them there', async () => {
    const r = await connected();
    const { chat, secret } = await r.start();
    const put = (id: string, to = chat) =>
      r.own(`/chat/files/${id}`, { method: 'PUT', headers: { 'x-chat': to }, body: PNG });
    expect((await put('x', 'gone')).status).toBe(404);
    for (let i = 0; i < MAX_CHAT_FILES; i++) expect((await put(`f${String(i)}`)).status).toBe(200);
    expect((await put('more')).status).toBe(429);
    const full = await r.post(`/chat/${chat}/file`, PNG, { 'x-chat-secret': secret });
    expect(full.status).toBe(503);
    expect((await r.own('/chat/files/nope')).status).toBe(404);
    const anyone = await r.fetchImpl(`${RELAY}/v1/sites/x/chat/files/f1`);
    expect(anyone.status).not.toBe(200);
  });
});

describe('AI answers, through the relay', () => {
  it('an answer, "that helped", and a person', async () => {
    const r = await connected();
    const a = createArticle(r.ctx, { title: 'Delivery', body: 'Delivery costs $8.' });
    setArticlePublished(r.ctx, a.id, true);
    saveAiAnswers(r.ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
    const js = async () => (await r.fetchImpl(`${r.base}/chat.js`)).text();
    expect(await js()).toContain('var AI = false;');
    await publishChatAi(r.ctx, r.fetchImpl);
    expect(await js()).toContain('var AI = true;');
    expect((await r.own('/chat', { method: 'PUT', body: '{}' })).status).toBe(400);

    const { chat, secret } = await r.start('What does delivery cost?');
    await pullRelay(r.ctx, r.fetchImpl);
    const model: ChatModel = {
      name: 'fake',
      chat: () =>
        Promise.resolve({
          content: JSON.stringify({ found: true, usedTexts: [1], answer: 'Delivery costs $8.' }),
          toolCalls: [],
        }),
    };
    await answerChats(r.ctx, model);
    const reply = chatMessages(r.ctx, chat).at(-1)?.text;
    // The link comes from SAM, not from the model.
    expect(reply).toBe(`🤖 AI: Delivery costs $8.\nDelivery: ${r.base}/help/${a.slug}`);

    expect((await r.post('/chat', { solved: true })).status).toBe(400);
    expect((await r.post('/chat', { chat, secret: 'bad', solved: true })).status).toBe(404);
    expect((await r.post('/chat', { chat, secret, solved: true })).status).toBe(202);
    await r.post('/chat', { chat, secret, text: 'I would like a word.', person: true });
    await pullRelay(r.ctx, r.fetchImpl);
    const x = chatExtras(r.ctx, chat);
    expect(x.answers[0]?.result).toBe('solved');
    expect(x.handedOverWhy).toBe('visitor');
    expect(listChats(r.ctx)).toHaveLength(1);
  });
});

describe('visitors on the website now', () => {
  const visit = { visitor: 'v'.repeat(24), url: 'https://bloom.example/roses', title: 'Roses' };

  it('shows the page and a known name, then forgets them', async () => {
    const r = await connected();
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toEqual([]);
    expect((await r.post('/live', visit)).status).toBe(202);
    expect(r.all()).not.toContain('roses');
    expect(r.all()).not.toContain('vvvv');
    const c = createContact(r.ctx, { email: 'ann@a.example', firstName: 'Ann' });
    r.ctx.db
      .prepare('INSERT INTO identities (anonymous_id, contact_id, identified_at) VALUES (?, ?, ?)')
      .run(`web:${visit.visitor}`, c.id, r.ctx.now().toISOString());
    await r.post('/live', { ...visit, url: 'https://bloom.example/tulips', title: 'Tulips' });
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toMatchObject([
      { url: 'https://bloom.example/tulips', title: 'Tulips', contactId: c.id, name: 'Ann' },
    ]);
    await r.post('/live', { ...visit, gone: true });
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toEqual([]);
    await r.post('/live', visit);
    r.sql.exec('UPDATE live SET at = ?', new Date(Date.now() - LIVE_MS - 1000).toISOString());
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toEqual([]);
  });

  it('respects "do not track", junk, and a relay that is away', async () => {
    const r = await connected();
    await r.post('/live', visit, { 'sec-gpc': '1' });
    await r.post('/live', visit, { dnt: '1' });
    expect((await r.post('/live', { url: 'x' })).status).toBe(400);
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toEqual([]);
    await r.post('/live', visit);
    r.sql.exec('UPDATE live SET data = ?', '{"v":1}');
    expect(await liveVisitors(r.ctx, r.fetchImpl)).toEqual([]);
    const away = (() => Promise.reject(new Error('offline'))) as typeof fetch;
    await expect(liveVisitors(r.ctx, away)).rejects.toThrow(/can’t be reached/);
    const old = (() => Promise.resolve(new Response('', { status: 404 }))) as typeof fetch;
    await expect(liveVisitors(r.ctx, old)).rejects.toThrow(/needs an update/);
    expect(await liveVisitors(makeCtx(), r.fetchImpl)).toBeNull();
  });
});

describe('the help centre in several languages', () => {
  it('gives visitors theirs, says when it is old, and finds mistyped words', async () => {
    const r = await connected();
    const a = createArticle(r.ctx, { title: 'Delivery', body: 'Delivery costs $8.' });
    setArticlePublished(r.ctx, a.id, true);
    const page = async (path: string, language = 'en-GB,en;q=0.9') => {
      const res = await r.fetchImpl(`${r.base}${path}`, {
        headers: { 'accept-language': language },
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    await publishHelpCentre(r.ctx, r.fetchImpl);
    expect(await page('/help')).not.toContain('hreflang');
    saveArticleVersion(r.ctx, a.id, { language: 'es', title: 'Envío', body: 'Cuesta $8.' });
    await publishHelpCentre(r.ctx, r.fetchImpl);
    const es = await page(`/help/${a.slug}`, 'es-MX,es;q=0.9');
    expect(es).toContain('<html lang="es">');
    expect(es).toContain('<h1>Envío</h1>');
    expect(es).not.toContain('may be older');
    expect(await page(`/help/${a.slug}`)).toContain('<h1>Delivery</h1>');
    expect(await page(`/help/${a.slug}?lang=es`)).toContain('<h1>Envío</h1>');
    expect(await page('/help?lang=es')).toContain('Envío');
    expect(await page('/help?lang=es&q=envio')).toContain('Envío');
    expect(await page('/help?q=delivrey')).toContain(`help/${a.slug}`);
    expect(await page('/help?q=shipping')).toContain(`help/${a.slug}`); // Means the same.
    updateArticle(r.ctx, a.id, { body: 'Delivery costs $9.' });
    await publishHelpCentre(r.ctx, r.fetchImpl);
    expect(await page(`/help/${a.slug}?lang=es`)).toContain('may be older');
    const bad = await r.own('/help', {
      method: 'PUT',
      body: JSON.stringify({
        title: 'T',
        articles: [
          {
            slug: 's',
            title: 't',
            html: '',
            text: '',
            category: null,
            updatedAt: '',
            versions: [1],
          },
        ],
      }),
    });
    expect(bad.status).toBe(400);
  });

  it('small helpers', () => {
    expect(withinTypos('delivrey', 'delivery', 1)).toBe(true);
    expect(withinTypos('abc', 'abcdef', 1)).toBe(false);
    expect(putRight([], ['roses'])).toEqual(['roses']);
    const ask = (language: string) =>
      pickLanguage(
        new Request(`${RELAY}/help`, { headers: { 'accept-language': language } }),
        ['es'],
        'en',
      );
    expect(ask('fr,es;q=0.5')).toBe('es');
    expect(ask('fr')).toBe('en');
  });
});
