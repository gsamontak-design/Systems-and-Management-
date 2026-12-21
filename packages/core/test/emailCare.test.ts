import { describe, expect, it } from 'vitest';
import { subscribe, unsubscribe } from '../src/channels/consent.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { sendEmail, type EmailTransport } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { recordEvent } from '../src/events/events.js';
import { emailHealth, emailVerdict } from '../src/insights/emailHealth.js';
import { emailResults } from '../src/insights/emailResults.js';
import { SEND_AGAIN_STEP, unopenedRecipients } from '../src/insights/unopened.js';
import { getSettings, saveSettings, type Settings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { enrollContact, tick } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
const transport: EmailTransport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };

function setup(settings: Partial<Settings> = {}) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
    ...settings,
  });
  const offer = createTemplate(ctx, { name: 'Offer', subject: 'Offer', body: 'x' });
  return { ctx, offer };
}

function person(ctx: TestCtx, name: string) {
  const c = createContact(ctx, { email: `${name}@mail.example` });
  subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
  return c;
}

const happened = (ctx: TestCtx, type: string, contactId: string, messageId: string) =>
  recordEvent(ctx, { type, contactId, source: 'system', properties: { messageId } });

describe('email limit per person', () => {
  it('holds back marketing over the limit for a week, never service messages', async () => {
    const { ctx, offer } = setup({ emailsPerPersonPerWeek: 2 });
    const receipt = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'R',
      body: 'x',
      kind: 'transactional',
    });
    const ann = person(ctx, 'ann');
    const send = (templateId: string, contactId = ann.id) =>
      sendEmail(ctx, transport, { contactId, templateId });
    expect((await send(receipt.id)).status).toBe('sent');
    expect((await send(offer.id)).status).toBe('sent');
    expect((await send(offer.id)).status).toBe('sent');
    const reason =
      'the contact already got 2 marketing emails in the last 7 days, your limit per person';
    expect(await send(offer.id)).toMatchObject({ status: 'suppressed', statusReason: reason });
    expect(emailResults(ctx, offer.id).recipients[0]).toMatchObject({ reason });
    expect((await send(receipt.id)).status).toBe('sent');
    expect((await send(offer.id, person(ctx, 'bo').id)).status).toBe('sent');
    saveSettings(ctx, { emailsPerPersonPerWeek: 1 });
    expect((await send(offer.id)).statusReason).toContain('1 marketing email in');
    ctx.advance(7 * DAY);
    expect((await send(offer.id)).status).toBe('sent');
    // Emptying the setting removes the limit.
    saveSettings(ctx, { emailsPerPersonPerWeek: null });
    expect(getSettings(ctx)).not.toHaveProperty('emailsPerPersonPerWeek');
    expect((await send(offer.id)).status).toBe('sent');
    for (const n of [0, 51, 1.5]) {
      expect(() => saveSettings(ctx, { emailsPerPersonPerWeek: n })).toThrow();
    }
    expect(() => saveSettings(ctx, { businessName: null })).toThrow();
  });
});

describe('email health', () => {
  it('judges by the limits', () => {
    const verdict = (...a: [number, number, number]) => {
      const v = emailVerdict(...a);
      return [v.verdict, v.advice.length];
    };
    expect(verdict(49, 49, 49)).toEqual(['too_few', 0]);
    expect(verdict(50, 0, 0)).toEqual(['good', 0]);
    expect(verdict(1000, 19, 4)).toEqual(['good', 0]);
    expect(verdict(1000, 20, 0)).toEqual(['watch', 1]);
    expect(verdict(1000, 0, 5)).toEqual(['watch', 1]);
    expect(verdict(1000, 49, 19)).toEqual(['watch', 2]);
    expect(verdict(1000, 50, 0)).toEqual(['bad', 1]);
    expect(verdict(1000, 20, 20)).toEqual(['bad', 2]);
  });

  it('counts the marketing email of the last 30 days, each outcome once', async () => {
    const { ctx, offer } = setup();
    expect(emailHealth(ctx)).toEqual({
      sent: 0,
      bounceRate: 0,
      unsubscribeRate: 0,
      openRate: null,
      verdict: 'too_few',
      advice: [],
    });
    const ann = person(ctx, 'ann');
    const send = () => sendEmail(ctx, transport, { contactId: ann.id, templateId: offer.id });
    await send();
    ctx.advance(31 * DAY);
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push((await send()).id);
    const [a = '', b = '', c = ''] = ids;
    happened(ctx, 'email.bounced', ann.id, a);
    happened(ctx, 'email.unsubscribed', ann.id, b);
    happened(ctx, 'email.opened', ann.id, c);
    happened(ctx, 'email.opened', ann.id, c);
    expect(emailHealth(ctx)).toMatchObject({
      sent: 50,
      bounceRate: 2,
      unsubscribeRate: 2,
      openRate: 2,
      verdict: 'bad',
    });
    expect(emailHealth(ctx).advice).toHaveLength(2);
  });
});

describe('sending again to people who did not open', () => {
  it('picks only the quiet, reachable people, and each only once', async () => {
    const { ctx, offer } = setup({ publicBaseUrl: 'https://t.bloom.example' });
    const names = ['quiet', 'opened', 'clicked', 'replied', 'bounced', 'left', 'gone', 'other'];
    const who = new Map<string, { id: string; messageId: string }>();
    for (const n of names) {
      const c = person(ctx, n);
      const m = await sendEmail(ctx, transport, { contactId: c.id, templateId: offer.id });
      who.set(n, { id: c.id, messageId: m.id });
    }
    const get = (n: string) => who.get(n) ?? { id: '', messageId: '' };
    for (const n of ['opened', 'clicked', 'replied', 'bounced']) {
      happened(ctx, `email.${n}`, get(n).id, get(n).messageId);
    }
    unsubscribe(ctx, get('left').id, 'email', 'link', get('left').messageId);
    unsubscribe(ctx, get('gone').id, 'email', 'asked by phone');
    expect(unopenedRecipients(ctx, offer.id)).toEqual([]);
    ctx.advance(DAY);
    const late = person(ctx, 'late');
    await sendEmail(ctx, transport, { contactId: late.id, templateId: offer.id });
    expect(unopenedRecipients(ctx, offer.id)).toEqual([get('quiet').id, get('other').id]);

    const registry = registerEmailActions(builtInActions(), transport);
    const wf = createWorkflow(ctx, registry, {
      name: 'Again',
      definition: {
        trigger: { type: 'manual' },
        entry: SEND_AGAIN_STEP,
        nodes: [
          {
            id: SEND_AGAIN_STEP,
            type: 'action',
            action: 'send_email',
            params: { templateId: offer.id, subject: 'Still here' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, get('quiet').id);
    // Waiting for the second send already counts.
    expect(unopenedRecipients(ctx, offer.id)).toEqual([get('other').id]);
    await tick(ctx, registry);
    ctx.advance(2 * DAY);
    expect(unopenedRecipients(ctx, offer.id)).toEqual([get('other').id, late.id]);
  });

  it('needs a marketing email and a way to see opens', () => {
    const { ctx, offer } = setup();
    expect(() => unopenedRecipients(ctx, offer.id)).toThrow("can't see who opens");
    const receipt = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'R',
      body: 'x',
      kind: 'transactional',
    });
    expect(() => unopenedRecipients(ctx, receipt.id)).toThrow('Only marketing');
  });
});
