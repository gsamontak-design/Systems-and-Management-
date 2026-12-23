import { expect, it } from 'vitest';
import { forwardedEmail } from '../src/channels/forwardedEmail.js';

it('reads a forward from Gmail', () => {
  expect(
    forwardedEmail(
      'For the file\r\n\r\n---------- Forwarded message ---------\r\nFrom: Ann Lee <Ann@mail.example>\r\nDate: Tue, 1 Dec 2026 at 10:00\r\nSubject: Roses\r\nTo: <hi@bloom.example>, Kim <kim@bloom.example>\r\nCc: bo@x.example\r\n\r\nHello!\r\n\r\nFrom: nobody special\r\nBye',
    ),
  ).toEqual({
    from: 'ann@mail.example',
    to: ['hi@bloom.example', 'kim@bloom.example', 'bo@x.example'],
    subject: 'Roses',
    body: 'Hello!\n\nFrom: nobody special\nBye',
  });
});

it('reads a quoted forward from an iPhone and one from Outlook', () => {
  expect(
    forwardedEmail(
      'Begin forwarded message:\n\n> From: ann@mail.example\n> Subject: Tulips\n> To: hi@bloom.example\n> \n> Two\n> bunches',
    ),
  ).toEqual({
    from: 'ann@mail.example',
    to: ['hi@bloom.example'],
    subject: 'Tulips',
    body: 'Two\nbunches',
  });
  expect(
    forwardedEmail(
      '________________________________\n*From:* Ann <ann@mail.example>\n*Sent:* Tuesday\n*To:* hi@bloom.example\n*Subject:* Lilies: white\n\nHi',
    ),
  ).toMatchObject({ from: 'ann@mail.example', subject: 'Lilies: white', body: 'Hi' });
});

it('finds nothing where there is no forwarded email', () => {
  expect(forwardedEmail('Hello\nFrom: me')).toBeNull();
  expect(forwardedEmail('From: ann@mail.example\nHello there')).toBeNull();
  expect(forwardedEmail('')).toBeNull();
  expect(forwardedEmail('From: ann@mail.example\nSubject: Hi')).toEqual({
    from: 'ann@mail.example',
    to: [],
    subject: 'Hi',
    body: '',
  });
});
