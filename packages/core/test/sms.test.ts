import { describe, expect, it } from 'vitest';
import { registerSmsActions } from '../src/channels/actions.js';
import {
  getSubscription,
  subscribe,
  suppress,
  suppressionReason,
} from '../src/channels/consent.js';
import { listMessages } from '../src/channels/email.js';
import {
  quietHoursEnd,
  receiveSms,
  sendSms,
  type OutgoingSms,
  type SmsTransport,
} from '../src/channels/sms.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions, RetryLater } from '../src/workflows/actions.js';
import { drain, enrollContact, enrollmentSteps, getEnrollment } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;

function fake(): SmsTransport & { sent: OutgoingSms[]; fail: string | null } {
  const t = {
    sent: [] as OutgoingSms[],
    fail: null as string | null,
    send: (sms: OutgoingSms) => {
      if (t.fail !== null) return Promise.reject(new Error(t.fail));
      t.sent.push(sms);
      return Promise.resolve({ providerMessageId: `SM${String(t.sent.length)}` });
    },
  };
  return t;
}

/** Starts at 10:00 London time, so it's daytime. */
function setup(timezone = 'Europe/London') {
  const ctx = makeCtx();
  ctx.advance(10 * HOUR);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone,
  });
  const ann = createContact(ctx, { firstName: 'Ann', phone: '+44 7700 900123' });
  subscribe(ctx, ann.id, { channel: 'sms', basis: 'consent', source: 'checkout' });
  return { ctx, ann };
}

async function expectRetryLater(p: Promise<unknown>): Promise<RetryLater> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RetryLater) return e;
    throw e;
  }
  throw new Error('expected RetryLater');
}

describe('sending texts', () => {
  it('fills personal fields, adds the opt-out line and records the message', async () => {
    const { ctx, ann } = setup();
    const t = fake();
    const m = await sendSms(ctx, t, {
      contactId: ann.id,
      text: 'Hi {{firstName}}, 20% off today!',
    });
    expect(t.sent[0]).toEqual({
      to: '+447700900123',
      text: 'Hi Ann, 20% off today!\nReply STOP to opt out',
      via: 'sms',
      messageId: m.id,
    });
    expect(m).toMatchObject({ channel: 'sms', status: 'sent', providerMessageId: 'SM1' });
    expect(contactTimeline(ctx, ann.id).items[0]).toMatchObject({ type: 'sms.sent' });
    // Already has the line: not added twice. Transactional: no line. WhatsApp: own event.
    await sendSms(ctx, t, { contactId: ann.id, text: 'Hi. Reply STOP to opt out' });
    expect(t.sent[1]?.text).toBe('Hi. Reply STOP to opt out');
    await sendSms(ctx, t, {
      contactId: ann.id,
      text: 'Your order shipped',
      kind: 'transactional',
      via: 'whatsapp',
    });
    expect(t.sent[2]).toMatchObject({ text: 'Your order shipped', via: 'whatsapp' });
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('whatsapp.sent');
    expect(listMessages(ctx, ann.id)).toHaveLength(3);
  });

  it('never sends twice with the same key, and retries after a failure', async () => {
    const { ctx, ann } = setup();
    const t = fake();
    t.fail = 'Twilio is down';
    const input = { contactId: ann.id, text: 'Hello', idempotencyKey: 'k1' };
    await expect(sendSms(ctx, t, input)).rejects.toThrow('Text could not be sent: Twilio is down');
    expect(listMessages(ctx, ann.id)[0]).toMatchObject({ status: 'failed' });
    t.fail = null;
    const a = await sendSms(ctx, t, input);
    const b = await sendSms(ctx, t, input);
    expect(b.id).toBe(a.id);
    expect(t.sent).toHaveLength(1);
    const odd: SmsTransport = {
      // A provider library that rejects with a bare string instead of an Error.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      send: () => Promise.reject('plain'),
    };
    await expect(sendSms(ctx, odd, { contactId: ann.id, text: 'x' })).rejects.toThrow('plain');
  });

  it('respects consent and the do-not-send list', async () => {
    const { ctx, ann } = setup();
    const t = fake();
    const bob = createContact(ctx, { phone: '+447700900456' });
    const m = await sendSms(ctx, t, { contactId: bob.id, text: 'Sale!' });
    expect(m).toMatchObject({
      status: 'suppressed',
      statusReason: "the contact hasn't agreed to sms marketing",
    });
    expect(contactTimeline(ctx, bob.id).items[0]?.type).toBe('sms.suppressed');
    suppress(ctx, 'sms', '+447700900123', 'complaint');
    expect(
      (await sendSms(ctx, t, { contactId: ann.id, text: 'Receipt', kind: 'transactional' })).status,
    ).toBe('suppressed');
    expect(t.sent).toHaveLength(0);
  });

  it('refuses empty or very long texts', async () => {
    const { ctx, ann } = setup();
    const t = fake();
    const code = async (text: string) => {
      try {
        await sendSms(ctx, t, { contactId: ann.id, text });
        return 'NONE';
      } catch (e) {
        return isSamError(e) ? e.code : 'OTHER';
      }
    };
    expect(await code('{{lastName}}')).toBe('VALIDATION');
    expect(await code('x'.repeat(1590))).toBe('VALIDATION');
  });
});

describe('quiet hours', () => {
  it('holds marketing texts at night until 8 in the morning, business time', async () => {
    const { ctx, ann } = setup('America/New_York');
    // 10:00 UTC is 05:00 in New York.
    const t = fake();
    const held = await expectRetryLater(sendSms(ctx, t, { contactId: ann.id, text: 'Sale!' }));
    expect(held.retryAt.toISOString()).toBe('2026-12-03T13:00:00.000Z');
    // Receipts still go.
    await sendSms(ctx, t, { contactId: ann.id, text: 'Receipt', kind: 'transactional' });
    expect(t.sent).toHaveLength(1);
    ctx.advance(3 * HOUR);
    expect(quietHoursEnd(ctx)).toBeNull();
  });

  it('works for late evenings and unknown time zones', () => {
    const { ctx } = setup('Not/AZone');
    expect(quietHoursEnd(ctx)).toBeNull(); // 10:00 UTC
    ctx.advance(12 * HOUR); // 22:00 UTC
    expect(quietHoursEnd(ctx)?.toISOString()).toBe('2026-12-04T08:00:00.000Z');
    const plain = makeCtx(); // no settings at all: UTC, midnight
    expect(quietHoursEnd(plain)?.toISOString()).toBe('2026-12-03T08:00:00.000Z');
  });
});

describe('texts people send back', () => {
  it('STOP unsubscribes at once, START opts back in', () => {
    const { ctx, ann } = setup();
    expect(receiveSms(ctx, { from: '+44 7700 900123', text: ' Stop! ', key: 'in1' })).toEqual({
      action: 'unsubscribed',
      contactId: ann.id,
    });
    expect(getSubscription(ctx, ann.id, 'sms')?.status).toBe('unsubscribed');
    expect(suppressionReason(ctx, 'sms', '+447700900123')).toBe('unsubscribed');
    // The same message delivered twice does nothing more.
    expect(receiveSms(ctx, { from: '+447700900123', text: 'STOP', key: 'in1' }).action).toBe(
      'recorded',
    );
    expect(
      receiveSms(ctx, { from: '+447700900123', text: 'start', key: 'in2', via: 'whatsapp' }).action,
    ).toBe('subscribed');
    expect(getSubscription(ctx, ann.id, 'sms')?.status).toBe('subscribed');
    expect(suppressionReason(ctx, 'sms', '+447700900123')).toBeNull();
    const types = contactTimeline(ctx, ann.id).items.map((e) => e.type);
    expect(types).toContain('whatsapp.received');
  });

  it('records other replies on the timeline and ignores unknown senders', () => {
    const { ctx, ann } = setup();
    const r = receiveSms(ctx, {
      from: '+447700900123',
      text: 'What time do you open?',
      key: 'in3',
      at: new Date('2026-12-03T09:00:00Z'),
    });
    expect(r.action).toBe('recorded');
    expect(contactTimeline(ctx, ann.id).items.find((x) => x.type === 'sms.received')).toMatchObject(
      {
        type: 'sms.received',
        occurredAt: '2026-12-03T09:00:00.000Z',
        properties: { text: 'What time do you open?' },
      },
    );
    expect(receiveSms(ctx, { from: '+15550000000', text: 'STOP', key: 'in4' })).toEqual({
      action: 'unknown_sender',
      contactId: null,
    });
    expect(receiveSms(ctx, { from: 'not a number', text: 'hi', key: 'in5' }).action).toBe(
      'unknown_sender',
    );
  });
});

describe('the "Send a text" workflow step', () => {
  async function run(ctx: TestCtx, contactId: string, params: Record<string, unknown>) {
    const t = fake();
    const reg = registerSmsActions(builtInActions(), t);
    const wf = createWorkflow(ctx, reg, {
      name: `Text ${ctx.newId()}`,
      definition: {
        trigger: { type: 'manual' },
        entry: 's',
        nodes: [{ id: 's', type: 'action', action: 'send_sms', params, next: null }],
      },
    });
    setWorkflowStatus(ctx, reg, wf.id, 'active');
    const e = enrollContact(ctx, wf.id, contactId);
    await drain(ctx, reg);
    return { t, e, steps: enrollmentSteps(ctx, e.id) };
  }

  it('sends, and reports suppressed sends without failing', async () => {
    const { ctx, ann } = setup();
    const ok = await run(ctx, ann.id, {
      text: 'Hi {{firstName}}',
      via: 'whatsapp',
      kind: 'transactional',
    });
    expect(ok.t.sent[0]).toMatchObject({ text: 'Hi Ann', via: 'whatsapp' });
    expect(getEnrollment(ctx, ok.e.id).status).toBe('completed');
    const bob = createContact(ctx, { phone: '+447700900999' });
    const blocked = await run(ctx, bob.id, { text: 'Sale' });
    expect(blocked.steps.find((s) => s.nodeId === 's')?.detail).toMatchObject({
      status: 'suppressed',
    });
  });

  it('waits for the morning instead of texting at night', async () => {
    const { ctx, ann } = setup();
    ctx.advance(12 * HOUR); // 22:00 London
    const night = await run(ctx, ann.id, { text: 'Sale' });
    expect(night.t.sent).toHaveLength(0);
    expect(getEnrollment(ctx, night.e.id).wakeAt).toBe('2026-12-04T08:00:00.000Z');
  });
});
