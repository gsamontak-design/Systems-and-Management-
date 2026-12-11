import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact, setContactArchived, updateContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { verifyTrackingToken } from '../src/security/tracking.js';
import { getSettings, saveSettings, type Settings } from '../src/settings/settings.js';
import { registerEmailActions } from '../src/channels/actions.js';
import {
  getSubscription,
  sendBlocker,
  subscribe,
  suppress,
  suppressionReason,
  unsubscribe,
  unsuppress,
} from '../src/channels/consent.js';
import {
  composeEmail,
  getMessage,
  listMessages,
  sendEmail,
  type EmailTransport,
  type OutgoingEmail,
} from '../src/channels/email.js';
import {
  createTemplate,
  deleteTemplate,
  escapeHtml,
  fieldValues,
  fillFields,
  getTemplate,
  listTemplates,
  renderBody,
  templateFields,
  updateTemplate,
} from '../src/channels/templates.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact, enrollmentSteps } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const business: Settings = {
  businessName: 'Bloom Florist',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St, Springfield',
};

function expectSamError(fn: () => unknown, code: string, messagePart?: string): SamError {
  try {
    fn();
  } catch (error) {
    expect(isSamError(error)).toBe(true);
    const e = error as SamError;
    expect(e.code).toBe(code);
    if (messagePart !== undefined) expect(e.message).toContain(messagePart);
    return e;
  }
  throw new Error('expected a SamError');
}

async function expectSamErrorAsync(fn: () => Promise<unknown>, code: string): Promise<SamError> {
  try {
    await fn();
  } catch (error) {
    expect(isSamError(error)).toBe(true);
    expect((error as SamError).code).toBe(code);
    return error as SamError;
  }
  throw new Error('expected a SamError');
}

/** A transport that remembers what it sent, and can be told to fail. */
function fakeTransport(): EmailTransport & { sent: OutgoingEmail[]; failWith: string | null } {
  const t = {
    sent: [] as OutgoingEmail[],
    failWith: null as string | null,
    send: (email: OutgoingEmail) => {
      if (t.failWith !== null) return Promise.reject(new Error(t.failWith));
      t.sent.push(email);
      return Promise.resolve({ providerMessageId: `prov-${String(t.sent.length)}` });
    },
  };
  return t;
}

function setup(settings: Partial<Settings> = {}) {
  const ctx = makeCtx();
  saveSettings(ctx, { ...business, ...settings });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'signup form' });
  const tpl = createTemplate(ctx, {
    name: 'Welcome',
    subject: 'Hi {{firstName | there}}!',
    body: 'Welcome to {{business.name}}.\n\nSee [our shop](https://bloom.example/shop).',
  });
  return { ctx, ann, tpl };
}

describe('business settings', () => {
  it('are empty until saved, then merge partial changes', () => {
    const ctx = makeCtx();
    expect(getSettings(ctx)).toBeNull();
    expect(saveSettings(ctx, business)).toEqual(business);
    const changed = saveSettings(ctx, { fromName: 'Bloom Team', emailsPerHour: 500 });
    expect(changed).toEqual({ ...business, fromName: 'Bloom Team', emailsPerHour: 500 });
    expect(getSettings(ctx)).toEqual(changed);
  });

  it('reject missing or bad details', () => {
    const ctx = makeCtx();
    expectSamError(() => saveSettings(ctx, { businessName: 'X' }), 'VALIDATION');
    expectSamError(
      () => saveSettings(ctx, { ...business, fromEmail: 'not an email' }),
      'VALIDATION',
    );
    expectSamError(
      () => saveSettings(ctx, { ...business, publicBaseUrl: 'ftp://x.example' }),
      'VALIDATION',
    );
    expect(getSettings(ctx)).toBeNull();
  });
});

describe('consent and the do-not-send list', () => {
  it('records subscriptions with their legal basis', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'a@mail.example' });
    expect(getSubscription(ctx, c.id, 'email')).toBeNull();
    const sub = subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    expect(sub).toMatchObject({ status: 'subscribed', basis: 'consent', source: 'form' });
    expect(contactTimeline(ctx, c.id).items.map((e) => e.type)).toContain('email.subscribed');
    expectSamError(
      () => subscribe(ctx, c.id, { channel: 'email', basis: 'withdrawn' as never, source: 'x' }),
      'VALIDATION',
    );
    expectSamError(
      () => subscribe(ctx, 'nope', { channel: 'email', basis: 'consent', source: 'x' }),
      'NOT_FOUND',
    );
  });

  it('unsubscribing also suppresses the address, which survives re-import', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'A@Mail.example' });
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
    const sub = unsubscribe(ctx, c.id, 'email', 'unsubscribe link');
    expect(sub).toMatchObject({ status: 'unsubscribed', basis: 'withdrawn' });
    expect(suppressionReason(ctx, 'email', ' a@mail.EXAMPLE ')).toBe('unsubscribed');
    expect(contactTimeline(ctx, c.id).items.map((e) => e.type)).toContain('email.unsubscribed');
    // Subscribing again (fresh consent) is allowed, but the address stays suppressed until removed.
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form again' });
    expect(sendBlocker(ctx, c.id, 'email', 'marketing')).toContain('do-not-send list');
    expect(unsuppress(ctx, 'email', 'a@mail.example')).toBe(true);
    expect(unsuppress(ctx, 'email', 'a@mail.example')).toBe(false);
    expect(sendBlocker(ctx, c.id, 'email', 'marketing')).toBeNull();
  });

  it('unsubscribing a contact without an address still records it', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { firstName: 'NoPhone' });
    expect(unsubscribe(ctx, c.id, 'sms', 'reply STOP').status).toBe('unsubscribed');
  });

  it('normalizes phone numbers and keeps the first reason', () => {
    const ctx = makeCtx();
    suppress(ctx, 'sms', '+1 (415) 555-0100', 'complaint');
    suppress(ctx, 'sms', '+14155550100', 'manual');
    expect(suppressionReason(ctx, 'sms', '+1 415 555 0100')).toBe('complaint');
    suppress(ctx, 'sms', 'weird', 'manual');
    expect(suppressionReason(ctx, 'sms', ' WEIRD ')).toBe('manual');
    expect(suppressionReason(ctx, 'email', 'none@x.example')).toBeNull();
  });

  it('explains why a message may not be sent', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'b@mail.example', phone: '+14155550101' });
    expect(sendBlocker(ctx, c.id, 'email', 'marketing')).toBe(
      "the contact hasn't agreed to email marketing",
    );
    expect(sendBlocker(ctx, c.id, 'email', 'transactional')).toBeNull();
    subscribe(ctx, c.id, { channel: 'sms', basis: 'consent', source: 'form' });
    expect(sendBlocker(ctx, c.id, 'sms', 'marketing')).toBeNull();

    // Unsubscribed addresses still get receipts; bounces and complaints get nothing.
    unsubscribe(ctx, c.id, 'email', 'link');
    expect(sendBlocker(ctx, c.id, 'email', 'transactional')).toBeNull();
    suppress(ctx, 'sms', '+14155550101', 'hard_bounce');
    expect(sendBlocker(ctx, c.id, 'sms', 'transactional')).toBe(
      'the address is on the do-not-send list (hard bounce)',
    );

    const noEmail = createContact(ctx, { firstName: 'Zed' });
    expect(sendBlocker(ctx, noEmail.id, 'email', 'transactional')).toBe(
      'the contact has no email address',
    );
    expect(sendBlocker(ctx, noEmail.id, 'sms', 'transactional')).toBe(
      'the contact has no phone number',
    );
    setContactArchived(ctx, noEmail.id, true);
    expect(sendBlocker(ctx, noEmail.id, 'email', 'transactional')).toBe('the contact is archived');
  });
});

describe('email templates', () => {
  it('can be created, listed, changed and deleted', () => {
    const ctx = makeCtx();
    const t = createTemplate(ctx, { name: 'B news', subject: 'News', body: 'Hello' });
    createTemplate(ctx, {
      name: 'A receipt',
      subject: 'Receipt',
      body: 'Thanks',
      kind: 'transactional',
    });
    expect(t.kind).toBe('marketing');
    expect(listTemplates(ctx).map((x) => x.name)).toEqual(['A receipt', 'B news']);
    ctx.advance(1000);
    const u = updateTemplate(ctx, t.id, { subject: 'Big news' });
    expect(u).toMatchObject({ name: 'B news', subject: 'Big news', body: 'Hello' });
    expect(u.updatedAt > t.updatedAt).toBe(true);
    expect(updateTemplate(ctx, t.id, { name: 'B news' }).name).toBe('B news');
    deleteTemplate(ctx, t.id);
    expectSamError(() => getTemplate(ctx, t.id), 'NOT_FOUND');
    expectSamError(() => {
      deleteTemplate(ctx, t.id);
    }, 'NOT_FOUND');
  });

  it('rejects duplicate names, multi-line subjects and unknown fields', () => {
    const ctx = makeCtx();
    const t = createTemplate(ctx, { name: 'One', subject: 'S', body: 'B' });
    createTemplate(ctx, { name: 'Two', subject: 'S', body: 'B' });
    const dup = expectSamError(
      () => createTemplate(ctx, { name: 'One', subject: 'S', body: 'B' }),
      'CONFLICT',
    );
    expect(dup.details).toEqual({ existingId: t.id });
    expectSamError(() => updateTemplate(ctx, t.id, { name: 'Two' }), 'CONFLICT');
    expectSamError(
      () => createTemplate(ctx, { name: 'X', subject: 'a\nBcc: evil', body: 'B' }),
      'VALIDATION',
    );
    expectSamError(
      () => createTemplate(ctx, { name: 'X', subject: 'Hi {{nickname}}', body: 'B' }),
      'VALIDATION',
      'Unknown personal field: {{nickname}}',
    );
    expectSamError(
      () => updateTemplate(ctx, t.id, { body: '{{a}} {{b}} {{a}}' }),
      'VALIDATION',
      'Unknown personal fields: {{a}}, {{b}}',
    );
  });

  it('knows custom fields', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'shoe_size',
      label: 'Shoe',
      type: 'number',
    });
    expect(templateFields(ctx)).toContain('custom.shoe_size');
    expect(
      createTemplate(ctx, { name: 'Shoes', subject: 'Size {{ custom.shoe_size }}', body: 'x' })
        .subject,
    ).toBe('Size {{ custom.shoe_size }}');
  });

  it('fills fields with values or fallbacks', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
    const acme = createCompany(ctx, { name: 'Acme', domain: 'acme.example' });
    const c = createContact(ctx, {
      email: 'joe@acme.example',
      firstName: 'Joe',
      custom: { plan: 'gold' },
    });
    const values = fieldValues(ctx, c, 'Bloom');
    expect(values).toMatchObject({
      firstName: 'Joe',
      lastName: '',
      fullName: 'Joe',
      'company.name': acme.name,
      'business.name': 'Bloom',
      'custom.plan': 'gold',
    });
    expect(fillFields('Hi {{firstName}} {{lastName | friend}} {{phone}}!', values)).toBe(
      'Hi Joe friend !',
    );
    const lone = createContact(ctx, { phone: '+14155550102' });
    expect(fieldValues(ctx, lone, 'B')['company.name']).toBe('');
  });

  it('renders safe HTML and plain text', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
    const r = renderBody(
      'Hi <b>there</b> **friend**\nline two\r\n\r\n- one [Shop](https://s.example/a?b=1&c=2)\n- **two**\n\n\n',
      (u) => `https://t.example/?u=${encodeURIComponent(u)}`,
    );
    expect(r.links).toEqual(['https://s.example/a?b=1&c=2']);
    expect(r.html).toBe(
      '<p>Hi &lt;b&gt;there&lt;/b&gt; <strong>friend</strong><br>line two</p>\n' +
        '<ul><li>one <a href="https://t.example/?u=https%3A%2F%2Fs.example%2Fa%3Fb%3D1%26c%3D2">Shop</a></li>' +
        '<li><strong>two</strong></li></ul>',
    );
    expect(r.text).toBe(
      'Hi <b>there</b> friend\nline two\n\n- one Shop (https://s.example/a?b=1&c=2)\n- two',
    );
    // Only http(s) links become links; anything else stays as escaped text.
    expect(renderBody('[x](javascript:alert(1))').html).toBe('<p>[x](javascript:alert(1))</p>');
  });

  it('renders pictures, colours and a page design, and keeps unsafe looks as text', () => {
    const r = renderBody(
      [
        '%% bg=#f5f5f7 card=#ffffff text=#222222 accent=#0a84ff font=serif',
        '% align=center color=#ff375f\n## Sale',
        '![Tulips](https://img.example/t.png?a=1&b=2)',
        '% bg=#ff9f0a\n>> [Shop](https://s.example)',
        '% color=red;x\nnot a look',
      ].join('\n\n'),
    );
    expect(r.html).toContain('<div style="background:#f5f5f7;padding:24px 12px">');
    expect(r.html).toContain("font-family:Georgia,'Times New Roman',serif");
    expect(r.html).toContain('<div style="text-align:center;color:#ff375f"><h2>Sale</h2></div>');
    expect(r.html).toContain('<img src="https://img.example/t.png?a=1&amp;b=2" alt="Tulips"');
    expect(r.html).toContain('background:#ff9f0a;color:#ffffff');
    expect(r.html).toContain('<p>% color=red;x<br>not a look</p>');
    expect(r.text).toBe('Sale\n\nTulips\n\nShop (https://s.example)\n\n% color=red;x\nnot a look');
    // Without a design line the email looks as before, with the usual button colour.
    expect(renderBody('>> [Go](https://g.example)').html).toContain('background:#1f6f5c');
  });

  it('renders buttons and dividers from the email designer', () => {
    const r = renderBody(
      '## Spring\n\n---\n\n>> [Book now](https://b.example/x?a=1&b=2)\n\n>> [not a button](javascript:x)',
      (u) => `T(${u})`,
    );
    expect(r.links).toEqual(['https://b.example/x?a=1&b=2']);
    expect(r.html).toContain('<hr>');
    expect(r.html).toContain('<a class="button" href="T(https://b.example/x?a=1&amp;b=2)"');
    expect(r.html).toContain('>Book now</a></p>');
    expect(r.html).toContain('<p>&gt;&gt; [not a button](javascript:x)</p>');
    expect(r.text).toBe(
      'Spring\n\nBook now (https://b.example/x?a=1&b=2)\n\n[not a button](javascript:x)',
    );
  });
});

describe('composing email', () => {
  it('needs business settings and an email address', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { firstName: 'No email' });
    const t = createTemplate(ctx, { name: 'T', subject: 'S', body: 'B' });
    expectSamError(() => composeEmail(ctx, t.id, c.id, 'm1'), 'VALIDATION', 'business details');
    saveSettings(ctx, business);
    expectSamError(() => composeEmail(ctx, t.id, c.id, 'm1'), 'VALIDATION', 'no email address');
  });

  it('adds a legal footer and mailto unsubscribe, without tracking when there is no public address', () => {
    const { ctx, ann, tpl } = setup({ fromName: 'Bloom\r\nBcc: x@evil.example' });
    const email = composeEmail(ctx, tpl.id, ann.id, 'm1');
    expect(email.from).toEqual({ name: 'Bloom Bcc: x@evil.example', address: business.fromEmail });
    expect(email.replyTo).toBeUndefined();
    expect(email.to).toBe('ann@mail.example');
    expect(email.subject).toBe('Hi Ann!');
    expect(email.headers).toEqual({
      'X-SAM-Message-Id': 'm1',
      'List-Unsubscribe': '<mailto:hello@bloom.example?subject=unsubscribe>',
    });
    expect(email.text).toContain('See our shop (https://bloom.example/shop)');
    expect(email.text).toContain(
      'Bloom Florist, 1 Market St, Springfield\nUnsubscribe: reply with "unsubscribe" to hello@bloom.example',
    );
    expect(email.html).toContain('<a href="https://bloom.example/shop">our shop</a>');
    expect(email.html).toContain('To unsubscribe, reply with &quot;unsubscribe&quot;');
    expect(email.html).not.toContain('<img');
  });

  it('tracks links and opens and offers one-click unsubscribe with a public address', () => {
    const { ctx, ann, tpl } = setup({
      publicBaseUrl: 'https://track.bloom.example/',
      replyTo: 'team@bloom.example',
    });
    const email = composeEmail(ctx, tpl.id, ann.id, 'm1');
    expect(email.replyTo).toBe('team@bloom.example');
    const unsub = /<https:\/\/track\.bloom\.example\/u\/([^>]+)>/.exec(
      email.headers['List-Unsubscribe'] ?? '',
    );
    expect(unsub).not.toBeNull();
    expect(email.headers['List-Unsubscribe']).toContain(
      '<mailto:team@bloom.example?subject=unsubscribe>',
    );
    expect(email.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(verifyTrackingToken(ctx, unsub?.[1] ?? '')).toEqual({
      kind: 'unsubscribe',
      contactId: ann.id,
      messageId: 'm1',
    });
    const click = /href="https:\/\/track\.bloom\.example\/t\/c\/([^"]+)">our shop/.exec(email.html);
    expect(verifyTrackingToken(ctx, click?.[1] ?? '')).toEqual({
      kind: 'click',
      contactId: ann.id,
      messageId: 'm1',
      url: 'https://bloom.example/shop',
    });
    const open = /<img src="https:\/\/track\.bloom\.example\/t\/o\/([^"]+)"/.exec(email.html);
    expect(verifyTrackingToken(ctx, open?.[1] ?? '')).toMatchObject({ kind: 'open' });
    expect(email.html).toContain('>Unsubscribe</a>');
    expect(email.text).toContain('Unsubscribe: https://track.bloom.example/u/');
  });

  it('leaves the footer off transactional email', () => {
    const { ctx, ann } = setup();
    const t = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'Your receipt',
      body: 'Thanks',
      kind: 'transactional',
    });
    const email = composeEmail(ctx, t.id, ann.id, 'm1');
    expect(email.headers).toEqual({ 'X-SAM-Message-Id': 'm1' });
    expect(email.text).toBe('Thanks');
  });
});

describe('sending email', () => {
  it('sends, records the message and adds it to the timeline', async () => {
    const { ctx, ann, tpl } = setup();
    const transport = fakeTransport();
    const m = await sendEmail(ctx, transport, { contactId: ann.id, templateId: tpl.id });
    expect(m).toMatchObject({
      status: 'sent',
      toAddress: 'ann@mail.example',
      subject: 'Hi Ann!',
      providerMessageId: 'prov-1',
      statusReason: null,
    });
    expect(m.sentAt).not.toBeNull();
    expect(transport.sent[0]?.messageId).toBe(m.id);
    expect(listMessages(ctx, ann.id).map((x) => x.id)).toEqual([m.id]);
    const sent = contactTimeline(ctx, ann.id).items.find((e) => e.type === 'email.sent');
    expect(sent?.properties).toEqual({ messageId: m.id, templateId: tpl.id, subject: 'Hi Ann!' });
    expect(() => getMessage(ctx, 'nope')).toThrow('was not found');
  });

  it('never sends twice with the same key', async () => {
    const { ctx, ann, tpl } = setup();
    const transport = fakeTransport();
    const input = { contactId: ann.id, templateId: tpl.id, idempotencyKey: 'k1' };
    const a = await sendEmail(ctx, transport, input);
    const b = await sendEmail(ctx, transport, input);
    expect(b.id).toBe(a.id);
    expect(transport.sent).toHaveLength(1);
  });

  it('records blocked sends as suppressed instead of failing', async () => {
    const { ctx, ann, tpl } = setup();
    unsubscribe(ctx, ann.id, 'email', 'link');
    const transport = fakeTransport();
    const m = await sendEmail(ctx, transport, { contactId: ann.id, templateId: tpl.id });
    expect(m).toMatchObject({ status: 'suppressed', subject: null });
    expect(m.statusReason).toContain('do-not-send list');
    expect(transport.sent).toHaveLength(0);
    expect(contactTimeline(ctx, ann.id).items.map((e) => e.type)).toContain('email.suppressed');
    const noEmail = createContact(ctx, { firstName: 'Zed' });
    const z = await sendEmail(ctx, transport, { contactId: noEmail.id, templateId: tpl.id });
    expect(z).toMatchObject({ status: 'suppressed', toAddress: '' });
  });

  it('marks provider failures, and a retry with the same key tries again', async () => {
    const { ctx, ann, tpl } = setup();
    const transport = fakeTransport();
    transport.failWith = 'SMTP 421 try later';
    const input = { contactId: ann.id, templateId: tpl.id, idempotencyKey: 'k2' };
    const err = await expectSamErrorAsync(() => sendEmail(ctx, transport, input), 'CONFLICT');
    expect(err.message).toBe('Email could not be sent: SMTP 421 try later');
    expect(listMessages(ctx, ann.id)[0]).toMatchObject({
      status: 'failed',
      statusReason: 'SMTP 421 try later',
    });
    transport.failWith = null;
    const ok = await sendEmail(ctx, transport, input);
    expect(ok.status).toBe('sent');
    expect(listMessages(ctx, ann.id)).toHaveLength(1);
  });

  it('reports non-Error failures too', async () => {
    const { ctx, ann, tpl } = setup();
    const transport: EmailTransport = {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      send: () => Promise.reject('socket closed'),
    };
    const err = await expectSamErrorAsync(
      () => sendEmail(ctx, transport, { contactId: ann.id, templateId: tpl.id }),
      'CONFLICT',
    );
    expect(err.message).toContain('socket closed');
  });
});

describe('the "Send email" workflow step', () => {
  async function run(
    ctx: TestCtx,
    contactId: string,
    templateId: string,
    transport: EmailTransport,
  ) {
    const registry = registerEmailActions(builtInActions(), transport);
    const wf = createWorkflow(ctx, registry, {
      name: 'Welcome series',
      definition: {
        trigger: { type: 'manual' },
        entry: 'send',
        nodes: [
          { id: 'send', type: 'action', action: 'send_email', params: { templateId }, next: null },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const enrollment = enrollContact(ctx, wf.id, contactId);
    await drain(ctx, registry);
    return enrollmentSteps(ctx, enrollment.id);
  }

  it('sends through the transport and records the outcome', async () => {
    const { ctx, ann, tpl } = setup();
    const transport = fakeTransport();
    const steps = await run(ctx, ann.id, tpl.id, transport);
    expect(transport.sent).toHaveLength(1);
    const step = steps.find((s) => s.nodeId === 'send');
    expect(step?.detail).toMatchObject({ status: 'sent' });
  });

  it('carries on when the contact may not be emailed', async () => {
    const { ctx, tpl } = setup();
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    updateContact(ctx, bob.id, { firstName: 'Bob' });
    const transport = fakeTransport();
    const steps = await run(ctx, bob.id, tpl.id, transport);
    expect(transport.sent).toHaveLength(0);
    expect(steps.find((s) => s.nodeId === 'send')?.detail).toMatchObject({
      status: 'suppressed',
      reason: "the contact hasn't agreed to email marketing",
    });
  });
});
