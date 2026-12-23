import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findContactByEmail } from '../src/crm/contacts.js';
import { openLiveSocket, type LiveHandlers } from '../src/security/liveSocket.js';
import {
  addLiveLink,
  createLiveLinks,
  listLiveLinks,
  removeLiveLink,
  switchLiveLink,
} from '../src/workflows/liveLinks.js';
import { makeCtx } from './helpers.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A small live server on this computer; `onOpen` gets the raw connection. */
async function serve(
  onOpen: (socket: Duplex) => void,
  answer: (key: string) => string = (key) =>
    createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64'),
) {
  const server = createServer((req, res) => {
    res.statusCode = req.url === '/key' ? 401 : 404;
    res.end();
  });
  const seen: string[] = [];
  server.on('upgrade', (req, socket) => {
    seen.push(String(req.headers.authorization));
    socket.on('error', () => undefined);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${answer(String(req.headers['sec-websocket-key']))}\r\n\r\n`,
    );
    onOpen(socket);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = new URL(`ws://live.test:${String((server.address() as AddressInfo).port)}/`);
  return { url, seen };
}
const here = { addresses: () => Promise.resolve(['127.0.0.1']) };

const frame = (first: number, data: string | Buffer): Buffer => {
  const b = Buffer.from(data);
  const head = b.length < 126 ? [first, b.length] : [first, 126, b.length >> 8, b.length & 255];
  return Buffer.concat([Buffer.from(head), b]);
};
const watch = () => {
  const texts: string[] = [];
  let closed: string | null = null;
  const on: LiveHandlers = {
    onText: (t) => texts.push(t),
    onClose: (why) => {
      closed = why;
    },
  };
  return { on, texts, closed: () => closed };
};
/** What a client frame says (they are masked). */
const unmask = (b: Buffer) => {
  const mask = b.subarray(2, 6);
  return b.subarray(6, 6 + ((b[1] ?? 0) & 127)).map((x, i) => x ^ (mask[i % 4] ?? 0));
};

describe('a live connection', () => {
  it('reads whole, split and long messages, answers pings and sends', async () => {
    const got: Buffer[] = [];
    let side: Duplex | null = null;
    const { url, seen } = await serve((s) => {
      side = s;
      s.on('data', (d: Buffer) => got.push(d));
      const long = frame(0x81, 'x'.repeat(300));
      s.write(Buffer.concat([frame(0x81, 'one'), frame(0x01, 'tw'), frame(0x89, 'hi')]));
      s.write(Buffer.concat([frame(0x80, 'o'), long.subarray(0, 3)]));
      setTimeout(() => s.write(long.subarray(3)), 20);
    });
    const w = watch();
    const live = await openLiveSocket(url, w.on, {
      ...here,
      headers: { Authorization: 'Bearer k' },
    });
    await vi.waitFor(() => {
      expect(w.texts).toEqual(['one', 'two', 'x'.repeat(300)]);
    });
    live.send('hello');
    await vi.waitFor(() => {
      const all = Buffer.concat(got);
      expect(all[0]).toBe(0x8a);
      expect(unmask(all).toString()).toBe('hi');
      expect(unmask(all.subarray(8)).toString()).toBe('hello');
    });
    expect(seen).toEqual(['Bearer k']);
    (side as Duplex | null)?.write(frame(0x88, ''));
    await vi.waitFor(() => {
      expect(w.closed()).toBe('The other side ended the connection');
    });
  });

  it.each([
    ['a masked frame', Buffer.from([0x81, 0x81, 0, 0, 0, 0, 65]), 'not read'],
    ['binary data', frame(0x82, 'x'), 'not read'],
    ['a huge frame', Buffer.from([0x81, 127, 0, 0, 0, 1, 0, 0, 0, 0]), 'too big'],
    [
      'a message that keeps growing',
      Buffer.concat([frame(0x01, 'x'.repeat(40_000)), frame(0x00, 'x'.repeat(40_000))]),
      'too big',
    ],
  ])('ends at %s', async (_what, bytes, why) => {
    const { url } = await serve((s) => s.write(bytes));
    const w = watch();
    await openLiveSocket(url, w.on, here);
    await vi.waitFor(() => {
      expect(w.closed()?.replace('can not', 'not')).toContain(why);
    });
    expect(w.texts).toEqual([]);
  });

  it('notices silence, a broken line and a wrong answer', async () => {
    const quiet = await serve(() => undefined);
    const w = watch();
    await openLiveSocket(quiet.url, w.on, { ...here, pingMs: 15 });
    await vi.waitFor(() => {
      expect(w.closed()).toBe('The other side stopped answering');
    });
    const cut = await serve((s) => setTimeout(() => s.destroy(), 10));
    const w2 = watch();
    await openLiveSocket(cut.url, w2.on, here);
    await vi.waitFor(() => {
      expect(w2.closed()).toContain('connection');
    });
    const wrong = await serve(
      () => undefined,
      () => 'nope',
    );
    await expect(openLiveSocket(wrong.url, w.on, here)).rejects.toThrow(/did not open/);
    await expect(openLiveSocket(new URL('/key', quiet.url), w.on, here)).resolves.toBeDefined();
  });

  it('never reaches this computer or the local network', async () => {
    const w = watch();
    for (const a of ['ws://127.0.0.1:9/', 'wss://192.168.1.1/', 'wss://[::1]/']) {
      await expect(openLiveSocket(new URL(a), w.on)).rejects.toThrow(/not a public/);
    }
  });
});

describe('live links', () => {
  const LINK = {
    name: 'Orders',
    secretUrl: 'wss://live.example.com/feed?token=hush',
    authorization: 'Bearer hush',
    firstMessage: '{"subscribe":"orders"}',
    emailField: 'customer.email',
    perMinute: 2,
  };
  function setup() {
    const ctx = makeCtx();
    const opened: { url: string; on: LiveHandlers; sent: string[]; closed: boolean }[] = [];
    const state = { refuse: false };
    const live = createLiveLinks(ctx, {
      open: (url, on) => {
        if (state.refuse) return Promise.reject(new Error('The address could not be reached'));
        const o = { url: url.href, on, sent: [] as string[], closed: false };
        opened.push(o);
        return Promise.resolve({
          send: (t: string) => o.sent.push(t),
          close: () => {
            o.closed = true;
          },
        });
      },
    });
    const link = addLiveLink(ctx, LINK);
    const now = () => listLiveLinks(ctx)[0];
    return { ctx, live, opened, state, link, now };
  }
  const order = (email: unknown) => JSON.stringify({ customer: { email }, total: 5 });

  it('connects when switched on, and uses a few messages a minute', async () => {
    const { ctx, live, opened, link, now } = setup();
    await live.sync();
    expect(opened).toEqual([]);
    expect(JSON.stringify(now())).not.toContain('hush');
    switchLiveLink(ctx, link.id, true);
    await live.sync();
    await live.sync();
    expect(opened).toMatchObject([{ url: LINK.secretUrl, sent: [LINK.firstMessage] }]);
    expect(now()).toMatchObject({ connected: true, address: 'wss://live.example.com' });
    const say = opened[0]?.on.onText ?? (() => undefined);
    say(order('ivy@mail.example'));
    say('not json');
    say(order('ivy@mail.example'));
    expect(now()).toMatchObject({ used: 1, nobody: 1, dropped: 1 });
    ctx.advance(60_000);
    say(order(5));
    say(order('no address'));
    expect(now()).toMatchObject({ used: 1, nobody: 3, dropped: 1 });
    const ivy = findContactByEmail(ctx, 'ivy@mail.example');
    expect(
      ctx.db.prepare("SELECT contact_id, properties FROM events WHERE type = 'live.message'").all(),
    ).toEqual([
      {
        contact_id: ivy?.id,
        properties: JSON.stringify({
          link: 'Orders',
          data: { customer: { email: 'ivy@mail.example' }, total: 5 },
        }),
      },
    ]);
    switchLiveLink(ctx, link.id, false);
    await live.sync();
    expect(opened[0]?.closed).toBe(true);
    expect(live.busy()).toBe(false);
    say(order('late@mail.example'));
    expect(findContactByEmail(ctx, 'late@mail.example')).toBeNull();
  });

  it('waits longer after each failure, and short again after a good connection', async () => {
    const { ctx, live, opened, state, link, now } = setup();
    switchLiveLink(ctx, link.id, true);
    state.refuse = true;
    const tries: number[] = [];
    for (let s = 0; s < 40; s++) {
      const before = ctx.db.prepare('SELECT problem FROM live_links').pluck().get();
      ctx.db.prepare('UPDATE live_links SET problem = NULL').run();
      await live.sync();
      if (now()?.problem !== null) tries.push(s);
      else ctx.db.prepare('UPDATE live_links SET problem = ?').run(before);
      ctx.advance(1000);
    }
    expect(tries).toEqual([0, 5, 15, 35]);
    state.refuse = false;
    ctx.advance(60_000);
    await live.sync();
    expect(now()).toMatchObject({ connected: true, problem: null });
    ctx.advance(120_000);
    opened[0]?.on.onClose('The connection broke');
    expect(now()).toMatchObject({ connected: false, problem: 'The connection broke' });
    ctx.advance(5_000);
    await live.sync();
    expect(opened).toHaveLength(2);
    live.stop();
    expect(opened[1]?.closed).toBe(true);
    await live.sync();
    expect(opened).toHaveLength(2);
  });

  it('refuses unsafe settings and forgets the key', async () => {
    const { ctx, live, link, now } = setup();
    for (const bad of [
      { secretUrl: 'ws://live.example.com' },
      { secretUrl: 'nonsense' },
      { secretUrl: 'wss://me:pw@live.example.com' },
      { emailField: 'a b' },
      { perMinute: 61 },
      { authorization: 'a\r\nHost: b' },
    ]) {
      expect(() => addLiveLink(ctx, { ...LINK, name: 'Other', ...bad })).toThrow();
    }
    expect(() => addLiveLink(ctx, { ...LINK, name: 'ORDERS' })).toThrow(/already/);
    switchLiveLink(ctx, link.id, true);
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key LIKE 'app:live%'").run();
    await live.sync();
    expect(now()?.problem).toContain('key can not be read');
    removeLiveLink(ctx, link.id);
    expect(listLiveLinks(ctx)).toEqual([]);
    expect(() => switchLiveLink(ctx, link.id, true)).toThrow();
    for (let i = 0; i < 10; i++) addLiveLink(ctx, { ...LINK, name: `L${String(i)}` });
    expect(() => addLiveLink(ctx, LINK)).toThrow(/10 live links/);
  });
});
