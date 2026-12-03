import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chatMessages,
  createArticle,
  findContactByEmail,
  getArticle,
  publishHelpCentre,
  setArticlePublished,
  listChats,
  pullRelay,
  pushChatReplies,
  relayPublicBaseUrl,
  relaySetupRequest,
  replyToChat,
  saveRelayConnection,
  saveSettings,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, type TestCtx } from '../../core/test/helpers.js';

/** Just the parts of Playwright this test uses (it is installed outside the repo). */
interface Locator {
  click: () => Promise<void>;
  fill: (text: string) => Promise<void>;
  isVisible: () => Promise<boolean>;
  boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
  textContent: () => Promise<string | null>;
  waitFor: (o?: { state?: 'visible' | 'hidden'; timeout?: number }) => Promise<void>;
  count: () => Promise<number>;
}
interface Page {
  goto: (url: string) => Promise<unknown>;
  url: () => string;
  content: () => Promise<string>;
  waitForURL: (pattern: RegExp) => Promise<void>;
  reload: () => Promise<unknown>;
  locator: (selector: string) => Locator & { nth: (i: number) => Locator; last: () => Locator };
  evaluate: <T>(fn: () => T) => Promise<T>;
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
      if (st.reader) {
        const rows = st.all(...bindings) as Record<string, SqlValue>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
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
    businessName: 'Bloom </script><b>Florist</b>',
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
});

describe('the chat bubble in a real browser', () => {
  it('lets a visitor chat with the business, both ways, safely', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 700 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(siteUrl);
    const bubble = page.locator('[data-sam-chat] .b');
    await bubble.waitFor();
    await bubble.click();
    // The name is shown as text, never run as HTML.
    expect(await page.locator('[data-sam-chat] .t').textContent()).toBe(
      'Bloom </script><b>Florist</b>',
    );
    // Fits on a phone.
    const box = await page.locator('[data-sam-chat] .p').boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= 375).toBe(true);

    await page.locator('[data-sam-chat] .em').fill('Visitor@Mail.example');
    await page.locator('[data-sam-chat] .tx').fill('Do you deliver on Sundays?');
    await page.locator('[data-sam-chat] .s').click();
    await page.locator('[data-sam-chat] .m.me').waitFor();
    expect(await page.locator('[data-sam-chat] .em').isVisible()).toBe(false);

    // The business's app collects it.
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    const [chat] = listChats(ctx);
    expect(chat?.contactId).toBe(findContactByEmail(ctx, 'visitor@mail.example')?.id);
    expect(chat?.page).toBe(`${siteUrl}/`);

    // A reply, including something that looks like HTML, shows up as plain text.
    replyToChat(ctx, chat?.id ?? '', 'Yes! <img src=x onerror="window.pwned=1">');
    expect((await pushChatReplies(ctx, fetchImpl)).sent).toBe(1);
    const reply = page.locator('[data-sam-chat] .m.them');
    await reply.waitFor({ timeout: 10_000 });
    expect(await reply.textContent()).toBe('Yes! <img src=x onerror="window.pwned=1">');
    expect(await page.evaluate(() => (globalThis as unknown as { pwned?: number }).pwned)).toBe(
      undefined,
    );
    const shots = process.env.SAM_SCREENSHOT_DIR;
    if (shots !== undefined) await page.screenshot({ path: `${shots}/chat-widget.png` });

    // After a reload the conversation is still there and carries on in the same chat.
    await page.reload();
    await page.locator('[data-sam-chat] .b').click();
    expect(await page.locator('[data-sam-chat] .m').count()).toBe(2);
    await page.locator('[data-sam-chat] .tx').fill('Great, thanks');
    await page.locator('[data-sam-chat] .s').click();
    await page.locator('[data-sam-chat] .m.me').nth(1).waitFor();
    expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
    expect(listChats(ctx)).toHaveLength(1);
    expect(chatMessages(ctx, chat?.id ?? '').map((m) => m.text)).toEqual([
      'Do you deliver on Sundays?',
      'Yes! <img src=x onerror="window.pwned=1">',
      'Great, thanks',
    ]);
    expect(errors).toEqual([]);
  });

  it('shows an unread badge when a reply arrives while closed', async () => {
    const page = await browser.newPage();
    await page.goto(siteUrl);
    await page.locator('[data-sam-chat] .b').click();
    await page.locator('[data-sam-chat] .em').fill('second@mail.example');
    await page.locator('[data-sam-chat] .tx').fill('Hello');
    await page.locator('[data-sam-chat] .s').click();
    await page.locator('[data-sam-chat] .m.me').waitFor();
    await page.locator('[data-sam-chat] .x').click();
    await pullRelay(ctx, fetchImpl);
    const chat = listChats(ctx).find(
      (c) => c.contactId === findContactByEmail(ctx, 'second@mail.example')?.id,
    );
    replyToChat(ctx, chat?.id ?? '', 'Hi there');
    await pushChatReplies(ctx, fetchImpl);
    // Closed bubbles check every 30 seconds.
    await page.locator('[data-sam-chat] .b.u').waitFor({ timeout: 40_000 });
    await page.locator('[data-sam-chat] .b').click();
    expect(await page.locator('[data-sam-chat] .m.them').textContent()).toBe('Hi there');
  });

  it('lets visitors search the help centre and vote, with no scripts allowed', async () => {
    const a = createArticle(ctx, {
      title: 'How do I get a refund?',
      body: '## Refunds\n\nWithin **30 days**.',
      category: 'Orders',
    });
    setArticlePublished(ctx, a.id, true);
    await publishHelpCentre(ctx, fetchImpl);
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const help = `${snippet.replace(/^<script src="|\/chat\.js" async><\/script>$/g, '')}/help`;
    await page.goto(help);
    await page.locator('input[type=search]').fill('refund');
    await page.locator('button[type=submit]').click();
    await page.waitForURL(/\?q=refund/);
    await page.locator('a[href="help/how-do-i-get-a-refund"]').click();
    await page.waitForURL(/\/help\/how-do-i-get-a-refund$/);
    expect(await page.locator('h2').textContent()).toBe('Refunds');
    await page.locator('button[value=yes]').click();
    await page.waitForURL(/\/vote$/);
    expect(await page.content()).toContain('Thanks for letting us know');
    await pullRelay(ctx, fetchImpl);
    expect(getArticle(ctx, a.id).helpfulYes).toBe(1);
    expect(errors).toEqual([]);
  });
});
