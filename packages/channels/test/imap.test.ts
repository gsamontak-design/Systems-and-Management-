import { readFileSync } from 'node:fs';
import hoodiecrow from 'hoodiecrow-imap';
import { afterEach, describe, expect, it } from 'vitest';
import {
  contactTimeline,
  createContact,
  getSubscription,
  listTickets,
  saveSettings,
  subscribe,
  suppressionReason,
} from '@sam/core';
import { checkMailbox, explainImapError, IMAP_PRESETS, type ImapConfig } from '../src/imap.js';
import { makeCtx, type TestCtx } from '../../core/test/helpers.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const cert = fixture('localhost-cert.pem');
const key = fixture('localhost-key.pem');
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-03T00:00:00Z');
const ago = (days: number) => new Date(NOW - days * DAY);

type Server = ReturnType<typeof hoodiecrow>;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.close(() => {
            r();
          });
        }),
    ),
  );
});

function mail(headers: Record<string, string>, body: string): string {
  return `${Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n')}\r\n\r\n${body.replace(/\n/g, '\r\n')}`;
}

const inbox = [
  {
    // Too old for the first look back.
    raw: mail({ From: 'ann@mail.example', Subject: 'Old', 'Message-ID': '<old@x>' }, 'Old news'),
    internaldate: ago(30),
  },
  {
    raw: mail(
      {
        From: 'Ann <ann@mail.example>',
        Subject: 'Re: Winter sale',
        'Message-ID': '<r1@mail.example>',
        'In-Reply-To': '<msg1@bloom.example>',
        Date: 'Wed, 02 Dec 2026 10:00:00 +0000',
      },
      'Yes please, two bunches!\n\nOn Tue, 1 Dec 2026, Bloom wrote:\n> Winter sale',
    ),
    internaldate: ago(1),
  },
  {
    raw: mail(
      {
        From: 'bob@mail.example',
        Subject: 'Out of office',
        'Message-ID': '<r2@mail.example>',
        'Auto-Submitted': 'auto-replied',
      },
      'I am away until Monday.',
    ),
    internaldate: ago(1),
  },
  {
    raw: mail(
      {
        From: 'carol@mail.example',
        Subject: 'Re: Winter sale',
        'Message-ID': '<r3@mail.example>',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Transfer-Encoding': 'quoted-printable',
      },
      'Unsubscribe\n\n> Winter sale =E2=80=94 20% off',
    ),
    internaldate: ago(1),
  },
  {
    raw: mail(
      {
        From: 'Mail Delivery System <MAILER-DAEMON@mx.example>',
        Subject: 'Undelivered Mail Returned to Sender',
        'Message-ID': '<b1@mx.example>',
      },
      'Final-Recipient: rfc822; dave@mail.example\nStatus: 5.1.1\n\nX-SAM-Message-Id: msg2',
    ),
    internaldate: ago(1),
  },
  {
    raw: mail(
      { From: 'stranger@else.example', Subject: 'Hi', 'Message-ID': '<s1@else.example>' },
      'Who are you?',
    ),
    internaldate: ago(1),
  },
  {
    raw: mail(
      { From: 'hi@bloom.example', Subject: 'Note to self', 'Message-ID': '<own@bloom.example>' },
      'Buy ribbon',
    ),
    internaldate: ago(1),
  },
];

async function start(
  messages: { raw: string; internaldate: Date }[],
  options: { uidvalidity?: number; tls?: boolean; plugins?: string[] } = {},
): Promise<number> {
  const server = hoodiecrow({
    storage: { INBOX: { uidvalidity: options.uidvalidity ?? 1, messages } },
    secureConnection: options.tls ?? true,
    credentials: { key, cert },
    plugins: options.plugins ?? [],
  });
  servers.push(server);
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', r);
  });
  return server.address().port;
}

const config = (port: number, extra: Partial<ImapConfig> = {}): ImapConfig => ({
  host: 'localhost',
  port,
  user: 'testuser',
  auth: { type: 'password', password: 'testpass' },
  ca: cert,
  ...extra,
});

function setup(): { ctx: TestCtx; ids: Record<string, string> } {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const ids: Record<string, string> = {};
  for (const name of ['ann', 'bob', 'carol', 'dave']) {
    const c = createContact(ctx, { email: `${name}@mail.example` });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'shop' });
    ids[name] = c.id;
  }
  const sent = ctx.db.prepare(
    `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, created_at)
     VALUES (?, 'email', ?, ?, 'Winter sale', 'sent', ?)`,
  );
  sent.run('msg1', ids.ann, 'ann@mail.example', ago(2).toISOString());
  sent.run('msg2', ids.dave, 'dave@mail.example', ago(2).toISOString());
  return { ctx, ids };
}

const types = (ctx: TestCtx, id: string) => contactTimeline(ctx, id).items.map((e) => e.type);

describe('reading the business mailbox', () => {
  it('finds replies, unsubscribes and bounces, then only looks at new mail', async () => {
    const { ctx, ids } = setup();
    const port = await start(inbox);
    const first = await checkMailbox(ctx, config(port));
    expect(first).toEqual({
      checked: 6,
      counts: {
        replied: 1,
        auto_reply: 1,
        unsubscribed: 1,
        bounced: 1,
        unknown_sender: 1,
        duplicate: 0,
        skipped: 1,
      },
    });
    const reply = contactTimeline(ctx, ids.ann ?? '').items.find((e) => e.type === 'email.replied');
    expect(reply).toMatchObject({
      occurredAt: '2026-12-02T10:00:00.000Z',
      properties: {
        messageId: 'msg1',
        subject: 'Re: Winter sale',
        text: 'Yes please, two bunches!',
      },
    });
    expect(types(ctx, ids.bob ?? '')).toContain('email.auto_reply');
    expect(types(ctx, ids.bob ?? '')).not.toContain('email.replied');
    expect(getSubscription(ctx, ids.carol ?? '', 'email')?.status).toBe('unsubscribed');
    expect(suppressionReason(ctx, 'email', 'dave@mail.example')).toBe('hard_bounce');
    expect(contactTimeline(ctx, ids.dave ?? '').items[0]).toMatchObject({
      type: 'email.bounced',
      properties: { hard: true, status: '5.1.1', messageId: 'msg2' },
    });

    // Nothing new: nothing to do.
    expect((await checkMailbox(ctx, config(port))).checked).toBe(0);
    // New mail on the next check, read in order and a few at a time.
    const more = [
      ...inbox,
      {
        raw: mail(
          { From: 'bob@mail.example', Subject: 'Back now', 'Message-ID': '<r4@mail.example>' },
          'Can I order roses?',
        ),
        internaldate: ago(0),
      },
      {
        raw: mail(
          { From: 'bob@mail.example', Subject: 'Also', 'Message-ID': '<r5@mail.example>' },
          'And tulips',
        ),
        internaldate: ago(0),
      },
    ];
    const port2 = await start(more);
    const next = await checkMailbox(ctx, config(port2), { maxMessages: 1 });
    expect(next.counts.replied).toBe(1);
    expect((await checkMailbox(ctx, config(port2))).counts.replied).toBe(1);
    // The mailbox was rebuilt (new UIDVALIDITY): look back again, without counting twice.
    const port3 = await start(more, { uidvalidity: 7 });
    const again = await checkMailbox(ctx, config(port3), { lookBackDays: 3 });
    expect(again.counts).toMatchObject({ duplicate: 6, unknown_sender: 1, skipped: 1 });
  });

  it('turns new email into tickets for a support mailbox', async () => {
    const { ctx } = setup();
    const port = await start(inbox);
    const r = await checkMailbox(ctx, config(port), { newMailTickets: true });
    // The stranger is now a contact with a ticket; the replies and bounce are as before.
    expect(r.counts).toMatchObject({ replied: 2, unknown_sender: 0, bounced: 1 });
    expect(listTickets(ctx).items.map((t) => t.subject)).toEqual(['Hi']);
  });

  it('starts from now on an empty mailbox, and works over STARTTLS', async () => {
    const { ctx } = setup();
    const port = await start([], { tls: false, plugins: ['STARTTLS'] });
    const cfg = config(port, { security: 'starttls' });
    expect((await checkMailbox(ctx, cfg)).checked).toBe(0);
    expect((await checkMailbox(ctx, cfg)).checked).toBe(0);
  });

  it('explains what went wrong', async () => {
    const { ctx } = setup();
    const port = await start(inbox);
    await expect(
      checkMailbox(ctx, config(port, { auth: { type: 'password', password: 'wrong' } })),
    ).rejects.toThrow('refused the sign-in');
    await expect(checkMailbox(ctx, config(port, { ca: undefined }))).rejects.toThrow(
      'certificate is not trusted',
    );
    const plain = await start(inbox, { tls: false });
    await expect(checkMailbox(ctx, config(plain, { security: 'starttls' }))).rejects.toThrow(
      'secure connection',
    );
    await expect(checkMailbox(ctx, config(1))).rejects.toThrow('Could not reach');
    await expect(
      checkMailbox(ctx, { user: 'x', auth: { type: 'password', password: 'y' } }),
    ).rejects.toThrow('pick your email provider');
    expect(IMAP_PRESETS.gmail.host).toBe('imap.gmail.com');
    expect(explainImapError({ code: 'ENOTFOUND' })).toContain('not found');
    expect(explainImapError({ code: 'AUTHENTICATIONFAILED' })).toContain('sign-in');
    expect(explainImapError('boom')).toBe('The mailbox could not be read: boom');
  });
});
