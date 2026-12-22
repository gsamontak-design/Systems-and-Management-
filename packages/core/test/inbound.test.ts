import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { contactTimeline, getEvent } from '../src/events/events.js';
import {
  contactForEmail,
  receiveFormSubmission,
  receiveWebhook,
  recordTrackingHit,
} from '../src/inbound/inbound.js';
import { applyRelayItem } from '../src/relay/relay.js';
import { createInboundWebhook, signWebhookBody } from '../src/security/inboundWebhooks.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

describe('things arriving from outside', () => {
  it('finds or creates contacts by email, ignoring blank details', () => {
    const ctx = makeCtx();
    const a = contactForEmail(ctx, 'a@mail.example', { firstName: ' ', lastName: 'Lee' });
    expect(a).toMatchObject({ firstName: null, lastName: 'Lee', source: 'api' });
    expect(contactForEmail(ctx, 'A@mail.example').id).toBe(a.id);
  });

  it('ignores forged codes and codes for deleted contacts', () => {
    const ctx = makeCtx();
    expect(recordTrackingHit(ctx, 'forged.code')).toBeNull();
    const c = createContact(ctx, { email: 'a@mail.example' });
    const unsub = signTrackingToken(ctx, { kind: 'unsubscribe', contactId: c.id, messageId: 'm' });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(c.id);
    expect(recordTrackingHit(ctx, unsub)?.kind).toBe('unsubscribe');
  });

  it('only accepts webhook bodies that are JSON objects', () => {
    const ctx = makeCtx();
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    for (const body of ['not json', '[1,2]']) {
      expect(() =>
        receiveWebhook(ctx, {
          hookId: hook.id,
          body,
          signature: signWebhookBody(hook.secret, body),
        }),
      ).toThrow('must be a JSON object');
    }
  });

  it('keeps form entries without an email on an anonymous visitor', () => {
    const ctx = makeCtx();
    const e = receiveFormSubmission(ctx, {
      formId: 'contact',
      fields: { Email: 'not an email', 'Last Name': 'X', question: 'Price?' },
      key: 'k1',
    });
    expect(e).toMatchObject({
      contactId: null,
      anonymousId: 'form:k1',
      properties: { form: 'contact', answers: { question: 'Price?' } },
    });
    // The same entry delivered twice is saved once.
    expect(receiveFormSubmission(ctx, { formId: 'contact', fields: {}, key: 'k1' }).id).toBe(e.id);
  });

  it('uses the time the relay saw something, but never a time in the future', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'a@mail.example' });
    const open = (m: string) =>
      signTrackingToken(ctx, { kind: 'open', contactId: c.id, messageId: m });
    applyRelayItem(ctx, 'site', {
      id: 1,
      at: '2026-12-01T10:00:00.000Z',
      kind: 'open',
      data: open('a'),
    });
    applyRelayItem(ctx, 'site', {
      id: 2,
      at: '2030-01-01T00:00:00.000Z',
      kind: 'open',
      data: open('b'),
    });
    applyRelayItem(ctx, 'site', { id: 3, at: 'garbage', kind: 'open', data: open('c') });
    const times = contactTimeline(ctx, c.id)
      .items.filter((e) => e.type === 'email.opened')
      .map((e) => getEvent(ctx, e.id).occurredAt)
      .sort();
    expect(times).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
      '2026-12-03T00:00:00.000Z',
    ]);
  });
});

describe('opens and clicks of one-to-one emails', () => {
  it("tells the contact's owner about the first open and first click only", () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, {
      email: 'sam@x.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const c = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann', ownerId: sam.id });
    const message = (id: string, key: string | null) =>
      ctx.db
        .prepare(
          `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, idempotency_key, created_at)
           VALUES (?, 'email', ?, 'ann@mail.example', 'Your quote', 'sent', ?, ?)`,
        )
        .run(id, c.id, key, ctx.now().toISOString());
    message('m1', null);
    message('m2', 'wf:campaign-step');
    const hit = (kind: 'open' | 'click', messageId: string) => {
      const token =
        kind === 'open'
          ? signTrackingToken(ctx, { kind, contactId: c.id, messageId })
          : signTrackingToken(ctx, { kind, contactId: c.id, messageId, url: 'https://x.example' });
      recordTrackingHit(ctx, token);
      ctx.advance(120_000);
    };
    ctx.advance(60_000);
    hit('open', 'm1');
    hit('open', 'm1');
    hit('click', 'm1');
    hit('click', 'm1');
    hit('open', 'm2');
    hit('click', 'm2');
    hit('open', 'unknown');
    const types = (
      ctx.db.prepare("SELECT type FROM events WHERE type LIKE 'email.%' ORDER BY id").all() as {
        type: string;
      }[]
    ).map((e) => e.type);
    expect(types.filter((t) => t === 'email.first_opened')).toHaveLength(1);
    expect(types.filter((t) => t === 'email.first_clicked')).toHaveLength(1);
    expect(types.filter((t) => t === 'email.opened')).toHaveLength(4);
    expect(listNotifications(ctx, sam.id).items.map((n) => n.text)).toEqual([
      'Ann clicked a link in your email “Your quote”',
      'Ann opened your email “Your quote”',
    ]);
  });
});
