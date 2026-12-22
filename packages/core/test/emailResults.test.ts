import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { recordEvent } from '../src/events/events.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { emailResults } from '../src/insights/emailResults.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import { subscribe, suppress } from '../src/channels/consent.js';
import { sendEmail, type EmailTransport } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { makeCtx } from './helpers.js';

const transport: EmailTransport = {
  send: () => Promise.resolve({ providerMessageId: 'p' }),
};

describe('results for one email', () => {
  it('counts each outcome once per email sent, with rates, links and recipients', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
    });
    const tpl = createTemplate(ctx, {
      name: 'Spring',
      subject: 'Spring',
      body: 'Hi [shop](https://bloom.example/shop) [blog](https://bloom.example/blog)',
    });
    const other = createTemplate(ctx, { name: 'Other', subject: 'O', body: 'x' });
    expect(emailResults(ctx, tpl.id)).toMatchObject({
      sent: 0,
      rates: { opened: 0 },
      recipients: [],
      firstSentAt: null,
    });

    const people = ['ann', 'bo', 'cy', 'di'].map((n) => {
      const c = createContact(ctx, { email: `${n}@mail.example`, firstName: n.toUpperCase() });
      subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
      return c;
    });
    const nameless = createContact(ctx, { email: 'ed@mail.example' });
    subscribe(ctx, nameless.id, { channel: 'email', basis: 'consent', source: 'form' });
    suppress(ctx, 'email', 'ed@mail.example', 'hard_bounce');
    const sends = [];
    for (const p of people) {
      sends.push({
        p,
        m: await sendEmail(ctx, transport, { contactId: p.id, templateId: tpl.id }),
      });
    }
    const skipped = await sendEmail(ctx, transport, {
      contactId: nameless.id,
      templateId: tpl.id,
    });
    expect(skipped.status).toBe('suppressed');
    const [a, b, c, d] = sends;
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      throw new Error('four sends expected');
    }
    await sendEmail(ctx, transport, { contactId: a.p.id, templateId: other.id });

    type Send = typeof a;
    const hit = (kind: 'open' | 'unsubscribe', x: Send, at?: Date) =>
      recordTrackingHit(
        ctx,
        signTrackingToken(ctx, { kind, contactId: x.p.id, messageId: x.m.id }),
        at,
      );
    const click = (x: Send, url: string) =>
      recordTrackingHit(
        ctx,
        signTrackingToken(ctx, { kind: 'click', contactId: x.p.id, messageId: x.m.id, url }),
      );
    ctx.advance(60_000);
    // Ann opens twice (a minute apart) and clicks both links; Bo clicks the shop.
    hit('open', a, new Date('2026-12-01T10:00:00Z'));
    hit('open', a, new Date('2026-12-01T10:05:00Z'));
    click(a, 'https://bloom.example/shop');
    click(a, 'https://bloom.example/blog');
    click(b, 'https://bloom.example/shop');
    hit('unsubscribe', c);
    recordEvent(ctx, {
      type: 'email.replied',
      contactId: b.p.id,
      source: 'api',
      properties: { messageId: b.m.id },
    });
    recordEvent(ctx, {
      type: 'email.bounced',
      contactId: d.p.id,
      source: 'system',
      properties: { messageId: d.m.id },
    });

    const r = emailResults(ctx, tpl.id);
    expect(r).toMatchObject({
      sent: 4,
      notSent: 1,
      opened: 1,
      clicked: 2,
      replied: 1,
      bounced: 1,
      unsubscribed: 1,
      rates: { opened: 25, clicked: 50, replied: 25, bounced: 25, unsubscribed: 25 },
      links: [
        { url: 'https://bloom.example/shop', people: 2 },
        { url: 'https://bloom.example/blog', people: 1 },
      ],
    });
    expect(r.firstSentAt).not.toBeNull();
    expect(r.recipients).toHaveLength(5);
    expect(r.recipients.find((x) => x.messageId === a.m.id)).toMatchObject({
      name: 'ANN',
      opened: true,
      clicked: true,
      replied: false,
    });
    expect(r.recipients.find((x) => x.messageId === skipped.id)).toMatchObject({
      name: 'ed@mail.example',
      status: 'suppressed',
      opened: false,
    });
    expect(emailResults(ctx, other.id)).toMatchObject({ sent: 1, opened: 0, links: [] });
    expect(() => emailResults(ctx, 'nope')).toThrow();
  });
});
