import { readFileSync } from 'node:fs';
import hoodiecrow from 'hoodiecrow-imap';
import { expect, it } from 'vitest';
import { findContactByEmail, listTickets } from '@sam/core';
import { checkMailbox } from '../src/imap.js';
import { makeCtx } from '../../core/test/helpers.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

it('makes contacts of new people who write, but not of newsletters', async () => {
  const cert = fixture('localhost-cert.pem');
  const message = (from: string, extra = '') => ({
    raw: `From: ${from}\r\nSubject: Hi\r\nMessage-ID: <1.${from}>\r\n${extra}\r\nHello`,
    internaldate: new Date(Date.parse('2026-12-02T00:00:00Z')),
  });
  const server = hoodiecrow({
    storage: {
      INBOX: {
        uidvalidity: 1,
        messages: [
          message('new@mail.example'),
          message('shop@news.example', 'List-Unsubscribe: <https://news.example/out>\r\n'),
        ],
      },
    },
    secureConnection: true,
    credentials: { key: fixture('localhost-key.pem'), cert },
    plugins: [],
  });
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', r);
  });
  try {
    const ctx = makeCtx();
    const { counts } = await checkMailbox(
      ctx,
      {
        host: 'localhost',
        port: server.address().port,
        user: 'testuser',
        auth: { type: 'password', password: 'testpass' },
        ca: cert,
      },
      { newMailContacts: true },
    );
    expect(counts).toMatchObject({ replied: 1, unknown_sender: 1 });
    expect(findContactByEmail(ctx, 'new@mail.example')).not.toBeNull();
    expect(findContactByEmail(ctx, 'shop@news.example')).toBeNull();
    expect(listTickets(ctx).items).toHaveLength(0);
  } finally {
    await new Promise<void>((r) => {
      server.close(() => {
        r();
      });
    });
  }
});
