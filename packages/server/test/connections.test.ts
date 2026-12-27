import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bulkMailbox,
  createContact,
  createCtx,
  createOutgoingWebhook,
  createTemplate,
  initWorkspace,
  isSamError,
  listBackups,
  listMailboxes,
  openWorkspaceDatabase,
  saveRelayConnection,
  saveSettings,
  saveStripeAccount,
  sendEmail,
  subscribe,
  type OutgoingEmail,
  type OutgoingSms,
  type LocalEngine,
} from '@sam/core';
import type { createSmtpTransport } from '@sam/channels';
import { createBackground, mailboxFromInput, type ConnectionDeps } from '../src/connections.js';
import { createSamServer } from '../src/server.js';
import { makeCtx, tempDir, type TestCtx } from '../../core/test/helpers.js';

const EMAIL: OutgoingEmail = {
  from: { name: 'Shop', address: 'owner@shop.test' },
  to: 'ann@example.com',
  subject: 'Hi',
  text: 'Hi',
  html: '<p>Hi</p>',
  headers: {},
  messageId: 'm1',
};
const SMS: OutgoingSms = { to: '+447700900123', text: 'Hi', via: 'sms' } as OutgoingSms;
const TWILIO = {
  provider: 'twilio' as const,
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'b'.repeat(32),
  from: '+447700900000',
};

function fakeSmtp(options: { verifyFails?: boolean } = {}) {
  const sent: { user: string; email: OutgoingEmail }[] = [];
  const closed: string[] = [];
  const make = ((config: { user: string }) => ({
    send: (email: OutgoingEmail) => {
      sent.push({ user: config.user, email });
      return Promise.resolve({ providerMessageId: `p-${String(sent.length)}` });
    },
    verify: () =>
      options.verifyFails === true
        ? Promise.reject(new Error('The mailbox refused the sign-in.'))
        : Promise.resolve(),
    close: () => {
      closed.push(config.user);
    },
  })) as unknown as typeof createSmtpTransport;
  return { make, sent, closed };
}

function ollamaFetch(state: { running: boolean; models: string[]; pullFails?: boolean }) {
  return ((url: string) => {
    if (!state.running) return Promise.reject(new Error('ECONNREFUSED'));
    if (url.endsWith('/api/version')) return Promise.resolve(Response.json({ version: '0.13.0' }));
    if (url.endsWith('/api/tags')) {
      return Promise.resolve(Response.json({ models: state.models.map((name) => ({ name })) }));
    }
    if (url.endsWith('/api/pull')) {
      const lines = state.pullFails
        ? ['{"error":"disk full"}']
        : [
            '{"status":"pulling manifest"}',
            '{"status":"downloading","total":100,"completed":40}',
            '{"status":"success"}',
          ];
      return Promise.resolve(new Response(lines.join('\n') + '\n'));
    }
    return Promise.resolve(new Response('nope', { status: 404 }));
  }) as typeof fetch;
}

describe('mailbox details', () => {
  it('turns one provider and app password into sending and reading settings', () => {
    expect(mailboxFromInput({ preset: 'gmail', user: 'a@b.co', password: 'pw' })).toEqual({
      smtp: { preset: 'gmail', user: 'a@b.co', auth: { type: 'password', password: 'pw' } },
      imap: { host: 'imap.gmail.com', user: 'a@b.co', auth: { type: 'password', password: 'pw' } },
      newMailTickets: false,
    });
    const custom = mailboxFromInput({
      smtpHost: 'mail.shop.test',
      smtpPort: 587,
      imapHost: 'imap.shop.test',
      imapPort: 993,
      user: 'a@shop.test',
      password: 'pw',
      newMailTickets: true,
    });
    expect(custom.smtp).toMatchObject({ host: 'mail.shop.test', port: 587 });
    expect(custom.imap).toMatchObject({ host: 'imap.shop.test', port: 993 });
    expect(custom.newMailTickets).toBe(true);
    expect(
      mailboxFromInput({ preset: 'icloud', user: 'a@b.co', password: 'pw', readReplies: false })
        .imap,
    ).toBeNull();
    const fails = (input: unknown) => {
      try {
        mailboxFromInput(input as never);
      } catch (e) {
        return isSamError(e, 'VALIDATION') ? e.message : 'other';
      }
      return 'none';
    };
    expect(fails({ user: 'a@b.co', password: 'pw' })).toContain('outgoing mail server');
    expect(fails({ smtpHost: 'mail.x', user: 'a@b.co', password: 'pw' })).toContain(
      'incoming mail server',
    );
    expect(fails({ preset: 'gmail', user: 'a@b.co' })).toContain('password');
  });
});

describe('background work and connections', () => {
  it('sends email and texts through the accounts saved now, not at start', async () => {
    const ctx = makeCtx();
    const smtp = fakeSmtp();
    const texts: OutgoingSms[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        makeSmtp: smtp.make,
        makeSms: () => ({
          send: (sms) => {
            texts.push(sms);
            return Promise.resolve({ providerMessageId: 'SM1' });
          },
        }),
      },
    });
    expect(bg.registry.list().map((a) => a.name)).toEqual(
      expect.arrayContaining(['send_email', 'send_survey', 'send_sms', 'web_request']),
    );
    await expect(bg.email.send(EMAIL)).rejects.toThrow('Connect your mailbox');
    await expect(bg.sms.send(SMS)).rejects.toThrow('Connect your Twilio account');
    expect(bg.registry.needsFor(ctx, ['send_email', 'send_sms', 'ai_write'])).toEqual([
      'Connect your mailbox in Settings > Connections',
      'Connect your Twilio account in Settings > Connections',
      'Turn on the local AI in Settings > Connections',
    ]);

    const c = bg.connections;
    expect(c.status(ctx)).toMatchObject({
      mailbox: { connected: false },
      texts: { connected: false },
      stripe: { connected: false },
      relay: { connected: false },
    });
    await expect(
      c.saveMailbox(ctx, { preset: 'gmail', user: 'one@shop.test', password: 'pw' }),
    ).resolves.toEqual({ email: 'one@shop.test' });
    expect(smtp.closed).toEqual(['one@shop.test']); // the test sign-in is closed again
    expect(c.status(ctx).mailbox).toEqual({
      connected: true,
      email: 'one@shop.test',
      server: 'Gmail / Google Workspace',
      readsReplies: true,
      newMailTickets: false,
      newMailContacts: false,
    });
    await bg.email.send(EMAIL);
    await bg.email.send(EMAIL);
    await c.saveMailbox(ctx, {
      smtpHost: 'mail.shop.test',
      user: 'two@shop.test',
      password: 'pw',
      readReplies: false,
    });
    expect(c.status(ctx).mailbox).toMatchObject({ server: 'mail.shop.test', readsReplies: false });
    await bg.email.send(EMAIL);
    expect(smtp.sent.map((s) => s.user)).toEqual([
      'one@shop.test',
      'one@shop.test',
      'two@shop.test',
    ]);
    c.removeMailbox(ctx);
    expect(c.status(ctx).mailbox).toEqual({ connected: false });
    await expect(bg.email.send(EMAIL)).rejects.toThrow('Connect your mailbox');

    expect(c.saveTexts(ctx, { ...TWILIO, whatsappFrom: '+447700900001' })).toEqual({
      from: '+447700900000',
    });
    expect(c.status(ctx).texts).toEqual({ connected: true, from: '+447700900000', whatsapp: true });
    await bg.sms.send(SMS);
    expect(texts).toHaveLength(1);
    expect(bg.registry.needsFor(ctx, ['send_survey', 'send_sms'])).toEqual([
      'Connect your mailbox in Settings > Connections',
    ]);
    expect(c.saveStripe(ctx, { secretKey: `rk_test_${'x'.repeat(24)}` })).toEqual({ live: false });
    expect(c.status(ctx).stripe).toEqual({ connected: true, live: false });
    bg.stop();
  });

  it('refuses a mailbox whose password does not work', async () => {
    const ctx = makeCtx();
    const bg = createBackground(ctx, {
      model: null,
      deps: { makeSmtp: fakeSmtp({ verifyFails: true }).make },
    });
    await expect(
      bg.connections.saveMailbox(ctx, { preset: 'gmail', user: 'a@b.co', password: 'bad' }),
    ).rejects.toThrow('refused the sign-in');
    expect(bg.connections.status(ctx).mailbox).toEqual({ connected: false });
  });

  it('runs each job only when its account is connected, and keeps the last problem', async () => {
    const ctx = makeCtx();
    const checks: unknown[] = [];
    const problems: string[] = [];
    let relayUp = false;
    const fetchImpl = ((url: string) => {
      if (url.includes('/v1/sites/')) {
        return Promise.resolve(
          relayUp
            ? Response.json({ items: [], more: false })
            : new Response('down', { status: 503 }),
        );
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }) as typeof fetch;
    const deps: ConnectionDeps = {
      makeSmtp: fakeSmtp().make,
      checkMailbox: ((_c: unknown, imap: unknown, options: unknown) => {
        checks.push({ imap, options });
        return Promise.resolve({ checked: 0, counts: {} });
      }) as never,
      fetch: fetchImpl,
    };
    const bg = createBackground(ctx, {
      model: null,
      deps,
      onError: (job, e) => problems.push(`${job}: ${e instanceof Error ? e.message : ''}`),
    });
    const jobs = () => Object.fromEntries(bg.connections.status(ctx).jobs.map((j) => [j.name, j]));
    expect(jobs().mailbox?.active).toBe(false);
    expect(jobs().relay?.active).toBe(false);
    expect(jobs().stripe?.active).toBe(false);
    expect(jobs().digest?.active).toBe(false);

    for (const name of [
      'automations',
      'mailbox',
      'relay',
      'stripe',
      'invoices',
      'scores',
    ] as const) {
      await bg.runJob(name);
    }
    expect(jobs().automations?.lastRun).not.toBeNull();
    expect(jobs().invoices?.lastRun).not.toBeNull();
    expect(jobs().scores?.lastError).toBeNull();
    expect(jobs().mailbox?.lastRun).toBeNull(); // not connected, so not run
    expect(checks).toHaveLength(0);

    await bg.connections.saveMailbox(ctx, {
      preset: 'zoho',
      user: 'a@b.co',
      password: 'pw',
      newMailTickets: true,
    });
    await bg.runJob('mailbox');
    expect(checks).toEqual([
      {
        imap: { host: 'imap.zoho.com', user: 'a@b.co', auth: { type: 'password', password: 'pw' } },
        options: { newMailTickets: true },
      },
    ]);
    await bg.runJob('invoices'); // with a mailbox, repeat invoices are emailed
    await bg.runJob('digest'); // nothing to send until it is switched on
    expect(jobs().digest).toMatchObject({ active: true, lastError: null });

    saveRelayConnection(ctx, {
      url: 'https://relay.example.workers.dev',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    await bg.runJob('relay');
    expect(jobs().relay?.lastError).toContain('503');
    expect(problems).toEqual(['relay: The relay answered 503']);
    relayUp = true;
    await bg.runJob('relay');
    expect(jobs().relay?.lastError).toBeNull();

    saveStripeAccount(ctx, { secretKey: `sk_test_${'y'.repeat(24)}` });
    await bg.runJob('stripe');
    expect(jobs().stripe).toMatchObject({ active: true, lastError: null });
    bg.stop();
  });

  it('makes the daily backup only when SAM has its workspace folder', async () => {
    const workspace = initWorkspace(tempDir('job'), { name: 'Shop' });
    const ctx = createCtx(openWorkspaceDatabase(workspace));
    const bg = createBackground(ctx, { model: null, deps: {}, workspace });
    await bg.runJob('backup');
    await bg.runJob('backup'); // not again within a day
    expect(listBackups(workspace).map((b) => b.kind)).toEqual(['automatic']);
    const none = createBackground(makeCtx(), { model: null, deps: {} });
    expect(none.connections.status(ctx).jobs.find((j) => j.name === 'backup')?.active).toBe(false);
    ctx.db.close();
  });

  it('posts events to outgoing webhooks in the background', async () => {
    const ctx = makeCtx();
    const posted: string[] = [];
    const fetch = ((url: URL) => {
      posted.push(url.toString());
      return Promise.resolve(new Response('ok'));
    }) as unknown as typeof globalThis.fetch;
    const bg = createBackground(ctx, { model: null, deps: { fetch } });
    createOutgoingWebhook(ctx, {
      name: 'Zap',
      url: 'https://203.0.113.9/hook',
      events: ['contact.*'],
    });
    createContact(ctx, { email: 'ann@bloom.example' });
    await bg.runJob('webhooks');
    expect(posted).toEqual(['https://203.0.113.9/hook']);
    bg.stop();
  });

  it('starts the jobs on a timer and stops them', async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeCtx();
      const bg = createBackground(ctx, { model: null, deps: {} });
      bg.start({ firstRunMs: 10, everyMs: { automations: 50 } });
      await vi.advanceTimersByTimeAsync(80);
      const status = bg.connections.status(ctx);
      expect(status.jobs.find((j) => j.name === 'automations')?.lastRun).not.toBeNull();
      expect(status.jobs.find((j) => j.name === 'scores')?.lastRun).not.toBeNull();
      bg.stop();
      bg.start();
      bg.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports errors to standard error by default', async () => {
    const ctx = makeCtx();
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const bg = createBackground(ctx, {
      model: null,
      deps: { fetch: () => Promise.resolve(new Response('x', { status: 500 })) },
    });
    saveRelayConnection(ctx, {
      url: 'https://relay.example.workers.dev',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    await bg.runJob('relay');
    expect(write).toHaveBeenCalledWith('Website visits, forms and chat: The relay answered 500\n');
  });

  it('sets up the local AI: status, download with progress, and plain problems', async () => {
    const ctx = makeCtx();
    const state = { running: false, models: [] as string[], pullFails: false };
    const bg = createBackground(ctx, {
      model: 'granite4.2:8b',
      deps: { ollama: { fetch: ollamaFetch(state) } },
    });
    const ai = bg.connections;
    await expect(ai.aiStatus()).resolves.toMatchObject({
      running: false,
      ready: false,
      model: 'granite4.2:8b',
      download: null,
      ollamaDownloadUrl: 'https://ollama.com/download',
    });
    await expect(ai.aiDownload()).rejects.toThrow('Ollama is not running');

    state.running = true;
    await expect(ai.aiStatus()).resolves.toMatchObject({ running: true, ready: false });
    const started = await ai.aiDownload();
    expect(started.download).toMatchObject({ model: 'granite4.2:8b', error: null });
    await vi.waitFor(async () => {
      expect((await ai.aiStatus()).download).toMatchObject({ status: 'done', percent: 100 });
    });
    state.models = ['granite4.2:8b'];
    await expect(ai.aiStatus()).resolves.toMatchObject({ ready: true, version: '0.13.0' });

    state.pullFails = true;
    await ai.aiDownload();
    await vi.waitFor(async () => {
      expect((await ai.aiStatus()).download?.error).toContain('disk full');
    });
    ctx.db.close();
  });

  it('does not start a second download while one is running', async () => {
    const ctx = makeCtx();
    let calls = 0;
    const slow = ((url: string) => {
      if (url.endsWith('/api/pull')) {
        calls += 1;
        return new Promise<Response>(() => undefined);
      }
      return ollamaFetch({ running: true, models: [] })(url);
    }) as typeof fetch;
    const bg = createBackground(ctx, { model: 'granite4.2:3b', deps: { ollama: { fetch: slow } } });
    await bg.connections.aiDownload();
    await bg.connections.aiDownload();
    expect(calls).toBe(1);
  });

  it('uses SAM’s own engine when SAM.app carries one: no Ollama needed', async () => {
    let downloaded = false;
    let downloads = 0;
    const engine: LocalEngine = {
      chatModel: { name: 'granite4.2:8b', chat: () => Promise.reject(new Error('unused')) },
      status: () => ({
        downloaded,
        running: false,
        download:
          downloads === 0
            ? null
            : { model: 'granite4.2:8b', status: 'downloading', percent: 40, error: null },
        downloadBytes: 5_347_917_952,
        unavailable: null,
      }),
      download: () => {
        downloads += 1;
      },
      stop: () => Promise.resolve(),
    };
    const bg = createBackground(makeCtx(), {
      model: 'granite4.2:8b',
      engine,
      deps: { ollama: { fetch: () => Promise.reject(new Error('no Ollama here')) } },
    });
    await expect(bg.connections.aiStatus()).resolves.toMatchObject({
      name: 'Systems and Management AI',
      engine: 'builtin',
      ready: false,
      downloadBytes: 5_347_917_952,
    });
    await expect(bg.connections.aiDownload()).resolves.toMatchObject({
      download: { percent: 40 },
    });
    expect(downloads).toBe(1);
    downloaded = true;
    await expect(bg.connections.aiStatus()).resolves.toMatchObject({
      ready: true,
      models: ['granite4.2:8b'],
    });
  });

  it('cannot download when the AI is turned off', async () => {
    const bg = createBackground(makeCtx(), {
      model: null,
      deps: { ollama: { fetch: () => Promise.reject(new Error('no Ollama here')) } },
    });
    await expect(bg.connections.aiDownload()).rejects.toThrow('turned off');
    expect((await bg.connections.aiStatus()).ready).toBe(false);
  });
});

describe('the connections part of the app API', () => {
  let server: Server | undefined;
  afterEach(async () => {
    const s = server;
    server = undefined;
    if (s !== undefined)
      await new Promise<void>((r) =>
        s.close(() => {
          r();
        }),
      );
  });

  async function start(ctx: TestCtx, withConnections: boolean) {
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        makeSmtp: fakeSmtp().make,
        ollama: { fetch: () => Promise.reject(new Error('no Ollama here')) },
      },
    });
    server = createSamServer({
      ctx,
      app: withConnections ? { connections: bg.connections, registry: bg.registry } : {},
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    let cookie = '';
    const call = async (op: string, body: unknown = {}) => {
      const res = await fetch(`${url}/api/${op}`, {
        method: 'POST',
        headers: { 'X-SAM-Request': '1', 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(body),
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie !== null) cookie = setCookie.split(';')[0] ?? '';
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    await call('setup', { email: 'owner@shop.test', name: 'Owner', password: 'correct horse 1' });
    return call;
  }

  it('saves accounts without ever sending secrets back', async () => {
    const ctx = makeCtx();
    const call = await start(ctx, true);
    const saved = await call('saveMailbox', {
      mailbox: { preset: 'gmail', user: 'owner@shop.test', password: 'app-password-1' },
    });
    expect(saved).toEqual({ status: 200, body: { result: { email: 'owner@shop.test' } } });
    expect((await call('saveTexts', { account: TWILIO })).status).toBe(200);
    expect(
      (await call('saveStripe', { account: { secretKey: `sk_live_${'z'.repeat(24)}` } })).body,
    ).toEqual({ result: { live: true } });
    const status = await call('connections');
    const text = JSON.stringify(status.body);
    expect(text).not.toContain('app-password-1');
    expect(text).not.toContain(TWILIO.authToken);
    expect(text).not.toContain('zzzz');
    expect(status.body.result).toMatchObject({
      mailbox: { connected: true },
      texts: { connected: true },
      stripe: { connected: true, live: true },
    });
    expect((await call('aiStatus')).body.result).toMatchObject({ model: null, ready: false });
    expect((await call('aiDownload')).status).toBe(409);
    expect((await call('removeMailbox')).body).toEqual({ result: null });
    const log = JSON.stringify(ctx.db.prepare('SELECT * FROM audit_log').all());
    expect(log).toContain('app.saveMailbox');
    expect(log).not.toContain('app-password-1');
    expect(log).not.toContain(TWILIO.authToken);
  });

  it('explains that connections need the SAM app', async () => {
    const call = await start(makeCtx(), false);
    const r = await call('connections');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('only be set up in the SAM app');
  });
});

it('sends marketing email through a mail service, slowly at first, and the rest as before', async () => {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Shop',
    fromName: 'Shop',
    fromEmail: 'hi@shop.test',
    postalAddress: '1 High St',
  });
  const smtp = fakeSmtp();
  const postmark = ((url: string) =>
    Promise.resolve(
      Response.json(url.includes('MessageStreamType') ? { MessageStreams: [{ ID: 'news' }] } : {}),
    )) as typeof fetch;
  const bg = createBackground(ctx, {
    model: null,
    deps: { makeSmtp: smtp.make, fetch: postmark },
  });
  const service = { service: 'postmark', password: 'token-token-1', from: 'news@shop.test' };
  await expect(bg.connections.addMailService(ctx, service)).rejects.toThrow('normal mailbox');
  await bg.connections.saveMailbox(ctx, { preset: 'gmail', user: 'hi@shop.test', password: 'pw' });
  await bg.connections.addMailService(ctx, service);
  await bg.connections.addMailService(ctx, service);
  expect(listMailboxes(ctx).map((m) => [m.name, m.email, m.isDefault])).toEqual([
    ['Main mailbox', 'hi@shop.test', true],
    ['Postmark', 'news@shop.test', false],
  ]);
  expect(bulkMailbox(ctx)?.limit).toBe(50);
  const template = (kind: 'marketing' | 'transactional') =>
    createTemplate(ctx, { name: kind, subject: 'Hi', body: 'Hello', kind }).id;
  const ids = [template('marketing'), template('transactional')];
  const people = Array.from({ length: 51 }, (_, i) => {
    const c = createContact(ctx, { email: `p${String(i)}@x.com` });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    return c.id;
  });
  await sendEmail(ctx, bg.email, { contactId: people[0] ?? '', templateId: ids[0] ?? '' });
  await sendEmail(ctx, bg.email, { contactId: people[0] ?? '', templateId: ids[1] ?? '' });
  expect(smtp.sent[0]).toMatchObject({
    user: 'token-token-1',
    email: {
      from: { address: 'news@shop.test' },
      replyTo: 'hi@shop.test',
      headers: { 'X-PM-Message-Stream': 'news' },
    },
  });
  expect(smtp.sent[1]).toMatchObject({
    user: 'hi@shop.test',
    email: { from: { address: 'hi@shop.test' } },
  });
  for (const contactId of people.slice(1, 50)) {
    await sendEmail(ctx, bg.email, { contactId, templateId: ids[0] ?? '' });
  }
  const last = { contactId: people[50] ?? '', templateId: ids[0] ?? '' };
  await expect(sendEmail(ctx, bg.email, last)).rejects.toThrow();
  ctx.advance(86_400_000);
  expect(bulkMailbox(ctx)?.limit).toBe(100);
  await sendEmail(ctx, bg.email, last);
  bg.connections.removeMailbox(ctx, bulkMailbox(ctx)?.mailboxId);
  expect(bulkMailbox(ctx)).toBeNull();
});
