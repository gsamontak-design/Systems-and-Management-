import { readFileSync } from 'node:fs';
import type { Server as TlsServer } from 'node:tls';
import hoodiecrow from 'hoodiecrow-imap';
import { afterEach, describe, expect, it } from 'vitest';
import {
  contactTimeline,
  createContact,
  createUser,
  getMail,
  listHeldMail,
  listMail,
  mailboxKey,
  saveNeverSaveList,
  saveSecret,
  saveSettings,
} from '@sam/core';
import { checkMailbox, type ImapConfig, type SaveOptions } from '../src/imap.js';
import { isReallyFrom } from '../src/mailCheck.js';
import { makeCtx } from '../../core/test/helpers.js';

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

let count = 0;
function mail(headers: Record<string, string>, body = 'Hello', days = 1) {
  const all = {
    'Message-ID': `<auto${String(count++)}@mail.example>`,
    Date: ago(days).toUTCString(),
    ...headers,
  };
  const head = Object.entries(all).map(([k, v]) => `${k}: ${v}`);
  return {
    raw: `${head.join('\r\n')}\r\n\r\n${body.replace(/\n/g, '\r\n')}`,
    internaldate: ago(days),
  };
}

async function start(
  inbox: ReturnType<typeof mail>[],
  sent: ReturnType<typeof mail>[] | null = [],
): Promise<ImapConfig> {
  const server = hoodiecrow({
    storage: {
      INBOX: { uidvalidity: 1, messages: inbox },
      '': {
        separator: '/',
        folders: sent === null ? {} : { Sent: { uidvalidity: 1, messages: sent } },
      },
    } as never,
    secureConnection: true,
    credentials: { key, cert },
    plugins: [],
  });
  // Without this, each small answer waits 40 ms on Linux.
  (server as unknown as { server: TlsServer }).server.on('secureConnection', (s) => {
    s.setNoDelay(true);
  });
  servers.push(server);
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', r);
  });
  return {
    host: 'localhost',
    port: server.address().port,
    user: 'testuser',
    auth: { type: 'password', password: 'testpass' },
    ca: cert,
  };
}

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  saveSecret(ctx, mailboxKey('main'), JSON.stringify({ smtp: { user: 'hi@bloom.example' } }));
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  return { ctx, ann };
}

const save = (days: number): SaveOptions => ({
  mailboxId: 'main',
  from: ago(days).toISOString(),
  since: ago(2).toISOString(),
});

const annWrites = (id: string, days = 1, more: Record<string, string> = {}) =>
  mail(
    {
      From: 'Ann <ann@mail.example>',
      To: 'hi@bloom.example',
      Subject: 'Roses',
      'Message-ID': id,
      ...more,
    },
    'Do you have roses?',
    days,
  );

describe('saving email from the mailbox', () => {
  it('reads received and sent email back to the chosen day, once', async () => {
    const { ctx, ann } = setup();
    const config = await start(
      [
        annWrites('<old@x>', 60),
        annWrites('<past@x>', 20),
        annWrites('<new@x>', 1, { 'In-Reply-To': '<ours@bloom.example>' }),
        annWrites('<away@x>', 1, { 'Auto-Submitted': 'auto-replied' }),
        mail({ From: 'stranger@else.example', To: 'hi@bloom.example', Subject: 'Hi' }),
      ],
      [
        mail(
          {
            From: 'hi@bloom.example',
            To: 'Ann <ann@mail.example>',
            Subject: 'Our offer',
            'Message-ID': '<ours@bloom.example>',
          },
          'See the offer',
          3,
        ),
        mail({ From: 'hi@bloom.example', To: 'dentist@else.example', Subject: 'Private' }),
      ],
    );
    const first = await checkMailbox(ctx, config, { save: save(30) });
    expect(first).toMatchObject({ saved: 4, noSentFolder: false });
    const all = listMail(ctx).items;
    const thread = all.find((c) => c.subject === 'Our offer' || c.unread > 0);
    expect(thread).toMatchObject({ status: 'open', unread: 1 });
    expect(all.filter((c) => c.unread > 0)).toHaveLength(1);
    const texts = contactTimeline(ctx, ann.id).items.filter((e) => e.type.startsWith('email.'));
    // New replies were on the timeline already; the older ones and ours are added.
    expect(texts.map((e) => e.type).sort()).toEqual([
      'email.auto_reply',
      'email.replied',
      'email.saved',
      'email.saved',
    ]);
    expect(await checkMailbox(ctx, config, { save: save(30) })).toMatchObject({ saved: 0 });
    // Reading further back adds only what is missing.
    expect(await checkMailbox(ctx, config, { save: save(90) })).toMatchObject({ saved: 1 });
    expect(listMail(ctx, { search: 'private' }).items).toEqual([]);
  });

  it('goes on next time after a big step, and leaves private addresses alone', async () => {
    const { ctx } = setup();
    createContact(ctx, { email: 'doc@clinic.example' });
    saveNeverSaveList(ctx, ['clinic.example']);
    const many = Array.from({ length: 60 }, (_, i) => annWrites(`<n${String(i)}@x>`));
    const config = await start(
      [mail({ From: 'doc@clinic.example', To: 'hi@bloom.example', Subject: 'Results' }), ...many],
      null,
    );
    const steps = [];
    for (let i = 0; i < 3; i++) steps.push(await checkMailbox(ctx, config, { save: save(5) }));
    expect(steps.map((s) => s.saved)).toEqual([50, 10, 0]);
    expect(steps[0]?.noSentFolder).toBe(true);
    expect(listMail(ctx, { search: 'Results' }).items).toEqual([]);
  });

  it('logs what the team sends in: sure ones at once, the rest after a look', async () => {
    const { ctx, ann } = setup();
    createUser(ctx, {
      email: 'kim@team.example',
      name: 'Kim',
      role: 'staff',
      password: 'correct horse battery',
    });
    const copy = (from: string, id: string) =>
      mail(
        {
          Received: 'from phone by mx.example for <hi+log@bloom.example>; Wed, 2 Dec 2026',
          From: from,
          To: 'ann@mail.example',
          Subject: 'Visit',
          'Message-ID': id,
        },
        'See you Friday',
      );
    const config = await start(
      [copy('kim@team.example', '<k@x>'), copy('hi@bloom.example', '<own@x>')],
      [
        mail({ From: 'hi@bloom.example', To: 'ann@mail.example', Subject: 'Else' }),
        copy('hi@bloom.example', '<own@x>'),
      ],
    );
    expect((await checkMailbox(ctx, config)).counts.skipped).toBe(2);
    // Ours is in our own Sent folder; nobody vouched for Kim's.
    expect(listHeldMail(ctx)).toMatchObject([{ sender: 'kim@team.example', kind: 'out' }]);
    const [saved] = listMail(ctx).items;
    expect(saved).toMatchObject({ contactId: ann.id, subject: 'Visit' });
    expect(getMail(ctx, saved?.id ?? '').messages).toHaveLength(1);
    expect(listMail(ctx).items).toHaveLength(1);
  });

  it('logs from the Sent folder while saving too', async () => {
    const { ctx, ann } = setup();
    const text = 'From: ann@mail.example\nSubject: Asked by phone\n\nTwo bunches';
    const config = await start(
      [],
      [mail({ From: 'hi@bloom.example', To: 'hi+log@bloom.example', Subject: 'Fwd' }, text)],
    );
    expect(await checkMailbox(ctx, config, { save: save(5) })).toMatchObject({ saved: 1 });
    expect(listMail(ctx, { contactId: ann.id }).items[0]?.subject).toBe('Asked by phone');
  });
});

describe('who an email is really from', () => {
  const lines = (...results: string[]) => [
    ...results.map((r) => ({
      key: 'authentication-results',
      line: `Authentication-Results: ${r}`,
    })),
    { key: 'from', line: 'From: kim@team.example' },
  ];
  const gmail = 'imap.gmail.com';
  const says = (host: string, ...results: string[]) =>
    isReallyFrom(lines(...results), 'kim@team.example', host);
  const good =
    'mx.google.com;\r\n dkim=pass header.i=@team.example; dmarc=pass (p=NONE) header.from=team.example';

  it('believes the provider', () => {
    expect(says(gmail, good)).toBe(true);
    expect(says(gmail, 'mx.google.com; dkim=pass header.i=@team.example header.s=a')).toBe(true);
    expect(
      says(
        'outlook.office365.com',
        'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=team.example; dmarc=pass action=none header.from=team.example;compauth=pass reason=100',
      ),
    ).toBe(true);
  });

  it('believes nobody else', () => {
    expect(says('mail.own.example', good)).toBe(false);
    expect(says(gmail)).toBe(false);
    expect(says(gmail, 'mx.google.com; dmarc=fail header.from=team.example', good)).toBe(false);
    expect(says(gmail, good.replace('mx.google.com', 'mx.evil.example'))).toBe(false);
    expect(says(gmail, 'mx.google.com; dmarc=pass header.from=evil.example')).toBe(false);
    expect(says(gmail, 'mx.google.com; dkim=pass header.i=@evil.example')).toBe(false);
    expect(says(gmail, 'mx.google.com; spf=pass smtp.mailfrom=team.example')).toBe(false);
    expect(says(gmail, `${good}; dmarc=pass header.from=team.example`)).toBe(false);
    expect(says(gmail, `mx.google.com; spf=pass smtp.mailfrom="x; ${good}"@evil.example`)).toBe(
      false,
    );
    const two = [...lines(good), { key: 'from', line: 'From: other@evil.example' }];
    expect(isReallyFrom(two, 'kim@team.example', gmail)).toBe(false);
    expect(isReallyFrom(lines(good), '', gmail)).toBe(false);
  });
});
