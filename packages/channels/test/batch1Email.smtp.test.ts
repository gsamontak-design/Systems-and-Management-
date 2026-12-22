import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { expect, it } from 'vitest';
import { createSmtpTransport } from '../src/smtp.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

it('shows open copies, never names hidden ones, and carries the files', async () => {
  const received: { to: string[]; raw: string }[] = [];
  const server = new SMTPServer({
    key: fixture('localhost-key.pem'),
    cert: fixture('localhost-cert.pem'),
    logger: false,
    onAuth: (_auth, _session, cb) => {
      cb(null, { user: 'sam' });
    },
    onData: (stream, session, cb) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        received.push({
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        cb();
      });
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const transport = createSmtpTransport({
    host: '127.0.0.1',
    port: (server.server.address() as AddressInfo).port,
    user: 'sam@bloom.example',
    auth: { type: 'password', password: 'app-pass' },
    ca: fixture('localhost-cert.pem'),
  });
  try {
    await transport.send({
      from: { name: 'Bloom', address: 'hello@bloom.example' },
      to: 'ann@mail.example',
      cc: ['boss@bloom.example'],
      deliverTo: ['boss@bloom.example', 'secret@bloom.example'],
      subject: 'Hi',
      text: 'Hi',
      html: '<p>Hi</p>',
      headers: {},
      messageId: 'm1',
      attachments: [{ filename: 'quote.txt', content: Buffer.from('ten roses') }],
    });
  } finally {
    transport.close();
    await new Promise<void>((r) => {
      server.close(() => {
        r();
      });
    });
  }
  expect(received).toHaveLength(1);
  const { to, raw } = received[0] ?? { to: [], raw: '' };
  expect(to).toEqual(['boss@bloom.example', 'secret@bloom.example']);
  expect(raw).toMatch(/^To: ann@mail\.example\r?$/m);
  expect(raw).toMatch(/^Cc: boss@bloom\.example\r?$/m);
  expect(raw).not.toContain('secret@');
  expect(raw).toContain('filename=quote.txt');
  expect(raw).toContain(Buffer.from('ten roses').toString('base64'));
});
