import { describe, expect, it } from 'vitest';
import {
  createInboundWebhook,
  createOutgoingWebhook,
  findContactByEmail,
  receiveWebhook,
  signWebhookBody,
  testOutgoingWebhook,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

describe('a webhook for programs that can’t sign', () => {
  it('takes its key as it is, and only its own', () => {
    const ctx = makeCtx();
    const easy = createInboundWebhook(ctx, {
      name: 'Zapier',
      eventType: 'zapier.lead',
      easy: true,
    });
    const strict = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order' });
    expect(strict.easyHeader).toBeNull();
    const send = (hookId: string, signature: string | undefined, body: object) =>
      receiveWebhook(ctx, { hookId, body: JSON.stringify(body), signature });
    const key = easy.easyHeader ?? '';
    expect(key).toMatch(/^key [\w-]{40,}$/);
    const lead = {
      Email: 'Ann@Example.com',
      'First name': 'Ann',
      phone: 'not a number',
      plan: 'Gold',
    };
    // A box named like a phone but filled with words doesn't lose the person.
    const event = send(easy.id, `${key} `, lead);
    expect(event).toMatchObject({ type: 'zapier.lead', properties: { plan: 'Gold' } });
    expect(findContactByEmail(ctx, 'ann@example.com')?.id).toBe(event.contactId);

    send(easy.id, key, {
      email: 'bo@example.com',
      first_name: 'Bo',
      last_name: 'Ray',
      mobile: null,
    });
    expect(findContactByEmail(ctx, 'bo@example.com')).toMatchObject({
      firstName: 'Bo',
      lastName: 'Ray',
    });
    // Signing still works too.
    const body = { email: 'bo@example.com' };
    send(easy.id, signWebhookBody(easy.secret, JSON.stringify(body)), body);

    for (const [id, signature] of [
      [easy.id, undefined],
      [easy.id, 'key '],
      [easy.id, key.slice(4)],
      [strict.id, key],
      [strict.id, 'key null'],
      [strict.id, `key ${strict.secret}`],
    ] as const) {
      expect(() => send(id, signature, body)).toThrow('Unknown webhook');
    }
    expect(() => send(easy.id, key, { name: 'x' })).toThrow('needs an "email"');
    // A signed webhook keeps every box as it came.
    const raw = { email: 'cy@example.com', phone: '12', traits: 'x' };
    expect(send(strict.id, signWebhookBody(strict.secret, JSON.stringify(raw)), raw)).toMatchObject(
      {
        properties: { phone: '12', traits: 'x' },
      },
    );
  });

  it('sends a test about a made-up person, so the other program sees the boxes', async () => {
    const ctx = makeCtx();
    const hook = createOutgoingWebhook(ctx, {
      name: 'Make',
      url: 'https://hook.example/1',
      events: ['deal.won'],
    });
    let sent = '';
    const done = await testOutgoingWebhook(ctx, hook.id, {
      lookup: () => Promise.resolve(['93.184.215.14']),
      fetch: (_url, init) => {
        sent = init?.body as string;
        return Promise.resolve(new Response('ok'));
      },
    } as Parameters<typeof testOutgoingWebhook>[2]);
    expect(done.status).toBe('sent');
    expect(JSON.parse(sent)).toMatchObject({ contact: { email: 'ann@example.com' } });
  });
});
