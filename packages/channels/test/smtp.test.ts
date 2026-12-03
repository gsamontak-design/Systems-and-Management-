import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createContact,
  createTemplate,
  isSamError,
  saveSettings,
  sendEmail,
  subscribe,
  type OutgoingEmail,
} from '@sam/core';
import {
  createSmtpTransport,
  explainSmtpError,
  SMTP_PRESETS,
  smtpConfigSchema,
  type SmtpConfig,
  type SmtpTransport,
} from '../src/smtp.js';
import { makeCtx } from '../../core/test/helpers.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const cert = fixture('localhost-cert.pem');
const key = fixture('localhost-key.pem');

interface Received {
  from: string;
  to: string[];
  raw: string;
}

const open: { servers: SMTPServer[]; transports: SmtpTransport[] } = {
  servers: [],
  transports: [],
};

afterEach(async () => {
  for (const t of open.transports.splice(0)) t.close();
  await Promise.all(
    open.servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
        }),
    ),
  );
});

/** A real SMTP server on localhost that accepts user "sam@bloom.example" / "app-pass". */
async function startServer(options: Partial<SMTPServerOptions> = {}) {
  const received: Received[] = [];
  const server = new SMTPServer({
    key,
    cert,
    authMethods: ['PLAIN', 'LOGIN', 'XOAUTH2'],
    logger: false,
    onAuth: (auth, _session, cb) => {
      const ok =
        auth.username === 'sam@bloom.example' &&
        (auth.method === 'XOAUTH2'
          ? auth.accessToken === 'token-123'
          : auth.password === 'app-pass');
      if (ok) cb(null, { user: auth.username });
      else cb(Object.assign(new Error('Invalid login'), { responseCode: 535 }));
    },
    onData: (stream, session, cb) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        received.push({
          from: session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        cb();
      });
    },
    ...options,
  });
  open.servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.server.address() as AddressInfo;
  return { port, received };
}

function transport(config: Partial<SmtpConfig> & { port: number }): SmtpTransport {
  const t = createSmtpTransport({
    host: '127.0.0.1',
    user: 'sam@bloom.example',
    auth: { type: 'password', password: 'app-pass' },
    ca: cert,
    ...config,
  });
  open.transports.push(t);
  return t;
}

const email: OutgoingEmail = {
  from: { name: 'Bloom', address: 'sam@bloom.example' },
  replyTo: 'team@bloom.example',
  to: 'ann@mail.example',
  subject: 'Hello Ann',
  text: 'Hi there',
  html: '<p>Hi there</p>',
  headers: { 'X-SAM-Message-Id': 'm1', 'List-Unsubscribe': '<mailto:team@bloom.example>' },
  messageId: 'm1',
};

describe('SMTP config', () => {
  it('needs a provider or a server address', () => {
    expect(
      smtpConfigSchema.safeParse({ user: 'a', auth: { type: 'password', password: 'p' } }).success,
    ).toBe(false);
    expect(
      smtpConfigSchema.safeParse({
        preset: 'gmail',
        user: 'a',
        auth: { type: 'password', password: 'p' },
      }).success,
    ).toBe(true);
    try {
      createSmtpTransport({ user: 'a', auth: { type: 'password', password: 'p' } });
      expect.unreachable();
    } catch (error) {
      expect(isSamError(error, 'VALIDATION')).toBe(true);
    }
  });

  it('knows the common providers', () => {
    expect(SMTP_PRESETS.gmail).toMatchObject({ host: 'smtp.gmail.com', port: 465 });
    expect(SMTP_PRESETS.microsoft365.port).toBe(587);
    const t = createSmtpTransport({
      preset: 'icloud',
      user: 'a@icloud.com',
      auth: { type: 'password', password: 'p' },
    });
    t.close();
    const custom = createSmtpTransport({
      host: 'mail.example.com',
      user: 'a',
      auth: { type: 'password', password: 'p' },
    });
    custom.close();
  });
});

describe('sending over SMTP', () => {
  it('upgrades with STARTTLS, signs in with a password and delivers the whole email', async () => {
    const { port, received } = await startServer();
    const t = transport({ port });
    await t.verify();
    const result = await t.send(email);
    expect(result.providerMessageId).toBe('<m1@bloom.example>');
    expect(received).toHaveLength(1);
    const got = received[0];
    expect(got?.from).toBe('sam@bloom.example');
    expect(got?.to).toEqual(['ann@mail.example']);
    expect(got?.raw).toContain('Subject: Hello Ann');
    expect(got?.raw).toContain('Reply-To: team@bloom.example');
    expect(got?.raw).toContain('Message-ID: <m1@bloom.example>');
    expect(got?.raw.toLowerCase()).toContain('x-sam-message-id: m1');
    expect(got?.raw).toContain('List-Unsubscribe: <mailto:team@bloom.example>');
    expect(got?.raw).toContain('<p>Hi there</p>');
  });

  it('uses TLS from the start and OAuth sign-in when asked', async () => {
    const { port, received } = await startServer({ secure: true });
    const t = transport({
      port,
      security: 'tls',
      auth: { type: 'oauth2', accessToken: 'token-123' },
    });
    const noReply: OutgoingEmail = { ...email };
    delete noReply.replyTo;
    await t.send(noReply);
    expect(received[0]?.raw).toContain('Message-ID: <m1@bloom.example>');
    expect(received[0]?.raw).not.toContain('Reply-To');
  });

  it('explains a refused sign-in', async () => {
    const { port } = await startServer();
    const t = transport({ port, auth: { type: 'password', password: 'wrong' } });
    await expect(t.verify()).rejects.toThrow('refused the sign-in');
    await expect(t.send(email)).rejects.toThrow('app password');
  });

  it('refuses servers that do not offer encryption', async () => {
    const { port, received } = await startServer({
      disabledCommands: ['STARTTLS'],
      authOptional: true,
    });
    const t = transport({ port });
    await expect(t.send(email)).rejects.toThrow();
    expect(received).toHaveLength(0);
  });

  it('refuses servers whose certificate is not trusted', async () => {
    const { port } = await startServer();
    const t = createSmtpTransport({
      host: '127.0.0.1',
      port,
      user: 'sam@bloom.example',
      auth: { type: 'password', password: 'app-pass' },
    });
    open.transports.push(t);
    await expect(t.verify()).rejects.toThrow();
  });

  it('explains a refused recipient', async () => {
    const { port } = await startServer({
      onRcptTo: (_address, _session, cb) => {
        cb(Object.assign(new Error('No such user'), { responseCode: 550 }));
      },
    });
    await expect(transport({ port }).send(email)).rejects.toThrow('refused an email address');
  });

  it('explains an unreachable server', async () => {
    const { port } = await startServer();
    await new Promise<void>((resolve) => {
      open.servers.pop()?.close(() => {
        resolve();
      });
    });
    await expect(transport({ port }).send(email)).rejects.toThrow("Couldn't reach");
  });

  it('works end to end with sendEmail', async () => {
    const { port, received } = await startServer();
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'sam@bloom.example',
      postalAddress: '1 Market St, Springfield',
    });
    const c = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    const tpl = createTemplate(ctx, { name: 'Hi', subject: 'Hi {{firstName}}', body: 'Hello!' });
    const m = await sendEmail(ctx, transport({ port }), { contactId: c.id, templateId: tpl.id });
    expect(m.status).toBe('sent');
    expect(m.providerMessageId).toBe(`<${m.id}@bloom.example>`);
    expect(received[0]?.raw).toContain('Subject: Hi Ann');
  });
});

describe('plain-words SMTP errors', () => {
  it('covers each kind of failure', () => {
    expect(explainSmtpError({ code: 'ETLS', message: 'x' })).toContain('secure connection');
    expect(explainSmtpError({ code: 'EMESSAGE', responseCode: 552, message: 'x' })).toContain(
      'refused the message',
    );
    expect(explainSmtpError({ code: 'EMESSAGE', responseCode: 451, message: 'x' })).toContain(
      'try again later',
    );
    expect(explainSmtpError({ code: 'EMESSAGE', message: 'x' })).toContain('try again later');
    expect(explainSmtpError({ code: 'OTHER', message: 'plain' })).toBe('plain');
    expect(explainSmtpError('just text')).toBe('just text');
    expect(explainSmtpError(null)).toBe('null');
    expect(explainSmtpError({ code: 'EDNS' })).toContain("Couldn't reach");
  });
});
