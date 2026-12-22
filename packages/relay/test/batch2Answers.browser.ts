import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  answerChats,
  chatExtras,
  collectChatFiles,
  createArticle,
  giveBackToAi,
  initWorkspace,
  listChats,
  liveVisitors,
  publishChatAi,
  pullRelay,
  pushChatReplies,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveAiAnswers,
  saveRelayConnection,
  saveSettings,
  sendChatFile,
  setArticlePublished,
  type ChatModel,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir, type TestCtx } from '../../core/test/helpers.js';

/** What a visitor sees: the AI's label, a person, files, and being seen live only after a yes. */

/** Just the parts of Playwright this test uses (it is installed outside the repo). */
interface Locator {
  click: () => Promise<void>;
  fill: (text: string) => Promise<void>;
  isVisible: () => Promise<boolean>;
  textContent: () => Promise<string | null>;
  waitFor: (o?: { state?: 'visible' | 'hidden'; timeout?: number }) => Promise<void>;
  setInputFiles: (f: { name: string; mimeType: string; buffer: Buffer }) => Promise<void>;
  last: () => Locator;
}
interface Page {
  goto: (url: string) => Promise<unknown>;
  locator: (selector: string) => Locator;
  waitForEvent: (e: 'download') => Promise<{ suggestedFilename: () => string }>;
  screenshot: (o: { path: string }) => Promise<unknown>;
  on: (event: 'pageerror', fn: (e: Error) => void) => void;
}
interface Browser {
  newPage: (o?: { viewport?: { width: number; height: number } }) => Promise<Page>;
  close: () => Promise<void>;
}
const { chromium } = createRequire(import.meta.url)('playwright') as {
  chromium: { launch: () => Promise<Browser> };
};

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

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const sites = new Map<string, RelaySite>();
const env: Env = {
  ADMIN_TOKEN: ADMIN,
  SITES: {
    idFromName: (name: string) => name,
    get: (id: never) => {
      const name = id as string;
      let site = sites.get(name);
      if (site === undefined) {
        site = new RelaySite({ storage: { sql: memorySql() } });
        sites.set(name, site);
      }
      return { fetch: (r: Request) => site.fetch(r) };
    },
  },
};

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
}

let relayServer: Server;
let siteServer: Server;
let relayUrl = '';
let siteUrl = '';
let browser: Browser;
let ctx: TestCtx;
let snippet = '';
const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
  worker.fetch(new Request(input, init), env)) as typeof fetch;

beforeAll(async () => {
  // The relay, as Cloudflare would run it, on its own address.
  relayServer = createServer((req, res) => {
    void (async () => {
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const r = await worker.fetch(
        new Request(`${relayUrl}${req.url ?? '/'}`, {
          method: req.method ?? 'GET',
          headers: req.headers as Record<string, string>,
          ...(hasBody ? { body: new Uint8Array(await body(req)) } : {}),
        }),
        env,
      );
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(Buffer.from(await r.arrayBuffer()));
    })();
  });
  relayUrl = await listen(relayServer);
  ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const res = await fetchImpl(`${relayUrl}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: relayUrl, siteId, pullKey });
  snippet = `<script src="${relayPublicBaseUrl(conn)}/chat.js" async></script>`;
  // The business's website, on a different address, with styles that try to interfere.
  siteServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<style>button,div{color:red!important;font-size:40px!important;background:yellow!important}</style>` +
        `</head><body><h1>Bloom</h1>${snippet}</body></html>`,
    );
  });
  siteUrl = await listen(siteServer);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
  relayServer.close();
  siteServer.close();
}, 60_000);

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(99, 5)]);
const model: ChatModel = {
  name: 'fake',
  chat: () =>
    Promise.resolve({
      content: JSON.stringify({ found: true, usedTexts: [], answer: 'Delivery costs $8.' }),
      toolCalls: [],
    }),
};

describe('AI answers as a visitor sees them', () => {
  it('says it is AI, takes "that helped", files both ways, and a person', async () => {
    const ws = initWorkspace(tempDir('widget'), { name: 'T' });
    const a = createArticle(ctx, { title: 'Delivery', body: 'Delivery costs $8.' });
    setArticlePublished(ctx, a.id, true);
    saveAiAnswers(ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
    await publishChatAi(ctx, fetchImpl);

    const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const at = (s: string) => page.locator(`[data-sam-chat] ${s}`);
    await page.goto(siteUrl);
    await at('.b').click();
    expect(await at('.n').textContent()).toContain('An AI assistant answers first');
    await at('.em').fill('v@mail.example');
    await at('.tx').fill('What does delivery cost?');
    await at('.s').click();
    await at('.m.me').waitFor();
    await pullRelay(ctx, fetchImpl);
    await answerChats(ctx, model);
    await pushChatReplies(ctx, fetchImpl, ws);
    await at('.m.them').waitFor({ timeout: 15_000 });
    expect(await at('.m.them .k').textContent()).toBe('AI');
    expect(await at('.m.them').textContent()).toBe('AIDelivery costs $8.');
    const shots = process.env.SAM_SCREENSHOTS;
    if (shots !== undefined) await page.screenshot({ path: `${shots}/widget-ai.png` });
    await at('.yes').click();
    await at('.yes').waitFor({ state: 'hidden' });

    await at('.f input').setInputFiles({
      name: 'a.txt',
      mimeType: 'text/plain',
      buffer: PNG.subarray(9),
    });
    await at('.e').waitFor();
    expect(await at('.e').textContent()).toContain('Only pictures');
    await at('.f input').setInputFiles({ name: 'vase.png', mimeType: 'image/png', buffer: PNG });
    await page.locator('text=Sent a file: vase.png').waitFor();
    await pullRelay(ctx, fetchImpl);
    await collectChatFiles(ctx, ws, fetchImpl);
    const id = listChats(ctx)[0]?.id ?? '';
    expect(chatExtras(ctx, id).files[0]).toMatchObject({ name: 'vase.png', status: 'ready' });
    expect(chatExtras(ctx, id).answers[0]?.result).toBe('solved');

    sendChatFile(ctx, ws, id, { name: 'offer.png', data: PNG.toString('base64') });
    await pushChatReplies(ctx, fetchImpl, ws);
    await at('.d').waitFor({ timeout: 40_000 });
    const download = page.waitForEvent('download');
    await at('.d').click();
    expect((await download).suggestedFilename()).toBe('offer.png');

    // A file from the team is a person joining; the AI gets the chat back first.
    expect(chatExtras(ctx, id).handedOverWhy).toBe('team');
    giveBackToAi(ctx, id);
    await at('.person').click();
    await at('.q').waitFor({ state: 'hidden' });
    await pullRelay(ctx, fetchImpl);
    expect(chatExtras(ctx, id).handedOverWhy).toBe('visitor');
    if (shots !== undefined) await page.screenshot({ path: `${shots}/widget-person.png` });
    expect(errors).toEqual([]);
  });

  it('shows someone live only after they said yes', async () => {
    snippet = snippet.replace('/chat.js', '/track.js');
    const page = await browser.newPage();
    await page.goto(siteUrl);
    await page.locator('button:text-is("Yes")').waitFor();
    expect(await liveVisitors(ctx, fetchImpl)).toEqual([]);
    await page.locator('button:text-is("Yes")').click();
    await expect.poll(async () => (await liveVisitors(ctx, fetchImpl))?.length).toBe(1);
    await page.goto('about:blank');
    await expect.poll(async () => (await liveVisitors(ctx, fetchImpl))?.length).toBe(0);
  });
});
