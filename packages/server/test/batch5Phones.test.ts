import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContact, createTask, recordEvent, setUserDisabled } from '@sam/core';
import { openWith, pairWith, sealWith } from '../../core/test/batch5Outside.phone.js';
import { appWithRelay } from './batch5Relay.kit.js';

type Kit = Awaited<ReturnType<typeof appWithRelay>>;
const kits: Kit[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(kits.splice(0).map((k) => k.app.stop()));
});
async function kit(o: Parameters<typeof appWithRelay>[0] = {}, open = true) {
  const k = await appWithRelay(o);
  kits.push(k);
  if (open) await k.call('openOutsideDoor', { door: 'phones' });
  return k;
}

/** The phone's page, talking through the relay only. */
async function phone(k: Kit, call: Kit['call'] = k.call, pin = '480913') {
  const { code, id } = await call<{ code: string; id: string }>('startPhonePairing');
  const carry = async (to: string, box: string) => {
    const res = await k.net(`${k.base}/phone/ask`, {
      method: 'POST',
      body: JSON.stringify({ to, box }),
    });
    if (!res.ok) throw new Error(`relay ${String(res.status)}`);
    return res.text();
  };
  const { channel, key } = await pairWith(code, carry);
  let n = 0;
  const ask = async (op: string, args: object = {}) => {
    const box = await sealWith(key, `up:${channel}`, { n: ++n, op, args });
    return (await openWith(key, `down:${channel}`, await carry(channel, box))) as {
      n: number;
      result?: never;
      error?: string;
    };
  };
  if (pin !== '') expect(await ask('choosePin', { pin })).toEqual({ n: 1, result: null });
  return { ask, code, pairing: id, channel, carry };
}

describe('phones through the relay', () => {
  it('off: the relay is told and asked nothing, and the page is not there', async () => {
    const k = await kit({}, false);
    await new Promise((r) => setTimeout(r, 60));
    expect(k.seen.filter((s) => s.url.includes('/outside'))).toEqual([]);
    for (const path of ['/phone', '/phone/', '/phone/app.js', '/connect/authorize'])
      expect((await k.net(k.base + path)).status, path).toBe(404);
    const post = await k.net(`${k.base}/phone/ask`, { method: 'POST', body: '{}' });
    expect(post.status).toBe(404);
  });

  it('an older relay is said plainly, and the door stays closed', async () => {
    const k = await kit({ old: true }, false);
    await expect(k.call('openOutsideDoor', { door: 'phones' })).rejects.toThrow(
      'Your online relay is an older version',
    );
    const d = await k.call<{ doors: { open: boolean }[] }>('outsideDoors');
    expect(d.doors.some((x) => x.open)).toBe(false);
  });

  it('shows the day, contacts and approvals, and the relay can read none of it', async () => {
    const k = await kit();
    const zoe = createContact(k.ctx, { firstName: 'Zoe', email: 'zoe@private.example' });
    const task = createTask(k.ctx, { title: 'Call Zoe about roses', contactId: zoe.id });
    const p = await phone(k);
    expect((await p.ask('hello')).result).toEqual({ hasPin: true, unlocked: true, name: 'Ann' });
    const tasks = (await p.ask('tasks', { status: 'open' })).result as unknown as {
      items: { title: string }[];
    };
    expect(tasks.items.map((t) => t.title)).toContain('Call Zoe about roses');
    await p.ask('setTaskDone', { id: task.id, done: true });
    expect((await p.ask('contact', { id: zoe.id })).result).toMatchObject({
      contact: { email: 'zoe@private.example' },
    });
    const all = k.seen.map((s) => s.url + s.body).join('\n');
    for (const secret of ['Zoe', 'roses', 'private.example', 'setTaskDone', '480913', p.code])
      expect(all, secret).not.toContain(secret);
    // Only the few things a phone is for, whatever the person may do at the computer.
    expect((await p.ask('exportContacts')).error).toBe('That does not work on a phone');
    expect((await p.ask('createUser')).error).toBe('That does not work on a phone');
    // Nothing waits at the relay afterwards.
    expect((await k.net(`${k.base}/phone/ask`, { method: 'POST', body: 'x' })).status).toBe(400);
  });

  it('does what its person may do, and stops when they leave', async () => {
    const k = await kit();
    const ben = await k.teammate('staff');
    const p = await phone(k, ben.call);
    const no = await p.ask('decideApproval', { enrollmentId: 'x', approved: true });
    expect(no.error).toMatch(/not allowed|not found/);
    const phones = await k.call<{ phones: { userName: string; id: string }[] }>('outsideMine');
    expect(phones.phones).toMatchObject([{ userName: 'Ben' }]);
    setUserDisabled(k.ctx, ben.user.id, true);
    await expect(p.ask('hello')).rejects.toThrow('relay 410');
  });

  it('locks, and is cut off at once from the computer', async () => {
    const k = await kit();
    const p = await phone(k);
    await p.ask('lock');
    expect((await p.ask('contacts')).result).toEqual({ locked: true });
    expect((await p.ask('hello')).result).toEqual({ hasPin: true, unlocked: false, name: null });
    expect((await p.ask('unlock', { pin: '000000' })).result).toEqual({ ok: false, left: 4 });
    await p.ask('unlock', { pin: '480913' });
    const { phones } = await k.call<{ phones: { id: string }[] }>('outsideMine');
    await k.call('cutOffPhone', { id: phones[0]?.id });
    await expect(p.ask('hello')).rejects.toThrow('relay 410');
  });

  it('closing the door cuts the way at both ends', async () => {
    const k = await kit();
    const p = await phone(k);
    await k.call('closeOutsideDoor', { door: 'all' });
    await expect(p.ask('hello')).rejects.toThrow('relay 404');
    const n = k.seen.filter((s) => s.url.includes('/outside')).length;
    await new Promise((r) => setTimeout(r, 60));
    expect(k.seen.filter((s) => s.url.includes('/outside'))).toHaveLength(n);
  });

  it('a relay that repeats or changes a message gets nowhere', async () => {
    const k = await kit();
    const p = await phone(k);
    const sent = k.seen.filter((s) => s.url.endsWith('/phone/ask')).at(-1);
    const again = await k.net(`${k.base}/phone/ask`, { method: 'POST', body: sent?.body ?? '' });
    expect(again.status).toBe(400);
    await expect(p.carry(p.channel, randomBytes(80).toString('base64url'))).rejects.toThrow('400');
    await expect(p.carry(`pair-${'a'.repeat(32)}`, 'b'.repeat(80))).rejects.toThrow('410');
  });
});

describe('notifications', () => {
  /** A browser that asked for notifications: opens them as RFC 8291 says. */
  function browser() {
    const keys = createECDH('prime256v1');
    keys.generateKeys();
    const auth = randomBytes(16);
    const target = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      p256dh: keys.getPublicKey().toString('base64url'),
      auth: auth.toString('base64url'),
    };
    const open = (sealed: Buffer) => {
      const salt = sealed.subarray(0, 16);
      const theirs = sealed.subarray(21, 86);
      const info = Buffer.concat([Buffer.from('WebPush: info\0'), keys.getPublicKey(), theirs]);
      const secret = Buffer.from(hkdfSync('sha256', keys.computeSecret(theirs), auth, info, 32));
      const part = (name: string, n: number) =>
        Buffer.from(hkdfSync('sha256', secret, salt, `Content-Encoding: ${name}\0`, n));
      const d = createDecipheriv('aes-128-gcm', part('aes128gcm', 16), part('nonce', 12));
      d.setAuthTag(sealed.subarray(-16));
      const text = Buffer.concat([d.update(sealed.subarray(86, -16)), d.final()]);
      return (JSON.parse(text.subarray(0, -1).toString()) as { text: string }).text;
    };
    return { target, open };
  }

  it('say what happened without a name, unless the person chose names', async () => {
    const k = await kit({ newsMs: 0 });
    const p = await phone(k);
    const b = browser();
    const pushes: { url: string; headers: Headers; text: string }[] = [];
    let status = 201;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('https://fcm.')) return real(url, init);
      const text = b.open(Buffer.from(init.body as Uint8Array));
      pushes.push({ url, headers: new Headers(init.headers), text });
      return new Response(null, { status });
    });
    const zoe = createContact(k.ctx, { firstName: 'Zoe' });
    const enquiry = () =>
      recordEvent(k.ctx, {
        type: 'form.submitted',
        source: 'system',
        contactId: zoe.id,
        properties: { formName: 'Weddings' },
      });
    enquiry();
    await p.ask('push', { target: b.target });
    await new Promise((r) => setTimeout(r, 30));
    expect(pushes).toEqual([]); // What was there before is no news.
    enquiry();
    await vi.waitFor(() => {
      expect(pushes).toHaveLength(1);
    });
    expect(pushes[0]?.text).toBe('New enquiry');
    expect(pushes[0]?.headers.get('content-encoding')).toBe('aes128gcm');
    expect(pushes[0]?.headers.get('authorization')).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=B/);
    await p.ask('push', { target: b.target, details: true });
    await new Promise((r) => setTimeout(r, 5));
    enquiry();
    await vi.waitFor(() => {
      expect(pushes).toHaveLength(2);
    });
    expect(pushes[1]?.text).toBe('Zoe filled in “Weddings”');
    // The relay saw neither.
    expect(k.seen.map((s) => s.body).join()).not.toContain('enquiry');
    // The phone's browser is gone: it is forgotten.
    status = 410;
    await new Promise((r) => setTimeout(r, 5));
    enquiry();
    await vi.waitFor(async () => {
      const { phones } = await k.call<{ phones: { notifies: boolean }[] }>('outsideMine');
      expect(phones[0]?.notifies).toBe(false);
    });
  });

  it('are only sent to the makers of browsers', async () => {
    const k = await kit();
    const bad = [
      'https://evil.example/x',
      'http://fcm.googleapis.com/x',
      'https://127.0.0.1/',
      'x',
    ];
    const res = await k.net(`https://relay.example/v1/sites/${k.siteId}/outside/push`, {
      method: 'POST',
      headers: { authorization: `Bearer ${k.pullKey}` },
      body: JSON.stringify({ items: bad.map((endpoint) => ({ endpoint, body: 'AAAA' })) }),
    });
    expect(await res.json()).toEqual({ statuses: [0, 0, 0, 0] });
  });
});

const real = globalThis.fetch;
