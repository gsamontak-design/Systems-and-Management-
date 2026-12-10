import { describe, expect, it } from 'vitest';
import { getSubscription, suppress } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createContact, findContactByEmail } from '../src/crm/contacts.js';
import { eraseContact, erasureConfirmation } from '../src/crm/privacy.js';
import { contactTimeline } from '../src/events/events.js';
import { createForm, getForm, submitForm, updateForm } from '../src/forms/forms.js';
import { confirmOptIn, requestOptIn, sendOptInEmails } from '../src/forms/optIn.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function setup(publicBaseUrl: string | null = 'https://relay.example/s/site'): TestCtx {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    ...(publicBaseUrl === null ? {} : { publicBaseUrl }),
  });
  createForm(ctx, {
    id: 'news',
    name: 'Newsletter',
    fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    consentLabel: 'Yes, send me emails',
    doubleOptIn: true,
  });
  return ctx;
}

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

const tokenOf = (e: OutgoingEmail | undefined) => /\/c\/(\S+)/.exec(e?.text ?? '')?.[1] ?? '';
const join = (ctx: TestCtx, key: string, email = 'ann@mail.example') =>
  submitForm(ctx, 'news', { email, _consent: 'yes' }, { key });

describe('double opt-in', () => {
  it('is off for forms unless switched on', () => {
    const ctx = setup();
    const plain = createForm(ctx, {
      id: 'plain',
      name: 'Plain',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
      consentLabel: 'Yes',
    });
    expect(plain.doubleOptIn).toBe(false);
    submitForm(ctx, 'plain', { email: 'bo@mail.example', _consent: 'yes' }, { key: 'p1' });
    const bo = findContactByEmail(ctx, 'bo@mail.example');
    expect(getSubscription(ctx, bo?.id ?? '', 'email')?.status).toBe('subscribed');
    // Editing a form keeps the setting.
    expect(updateForm(ctx, 'news', { name: 'News' }).doubleOptIn).toBe(true);
    expect(updateForm(ctx, 'news', { doubleOptIn: false }).doubleOptIn).toBe(false);
  });

  it('subscribes only after the emailed link is clicked', async () => {
    const ctx = setup();
    const event = join(ctx, 'k1');
    expect(event.properties).toMatchObject({ consent: true, awaitingConfirmation: true });
    const ann = findContactByEmail(ctx, 'ann@mail.example');
    if (ann === null) throw new Error('no contact');
    expect(getSubscription(ctx, ann.id, 'email')).toBeNull();
    // The same entry again (a relay retry) asks once.
    join(ctx, 'k1');

    const box = mailbox();
    expect(await sendOptInEmails(ctx, box)).toEqual({ sent: 1, failed: 0 });
    expect(await sendOptInEmails(ctx, box)).toEqual({ sent: 0, failed: 0 });
    const e = box.sent[0];
    expect(e?.to).toBe('ann@mail.example');
    expect(e?.subject).toBe('Please confirm your email for Bloom');
    expect(e?.text).toContain('https://relay.example/s/site/c/');
    expect(e?.html).toContain('Yes, send me emails');

    ctx.advance(DAY);
    expect(confirmOptIn(ctx, tokenOf(e))).toBe(true);
    expect(getSubscription(ctx, ann.id, 'email')).toMatchObject({
      status: 'subscribed',
      basis: 'consent',
      source: 'double_opt_in',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });
    const types = contactTimeline(ctx, ann.id).items.map((x) => x.type);
    expect(types).toContain('email.confirmed');
    // Clicking twice changes nothing.
    expect(confirmOptIn(ctx, tokenOf(e))).toBe(true);
    expect(
      contactTimeline(ctx, ann.id).items.filter((x) => x.type === 'email.confirmed'),
    ).toHaveLength(1);
    // Someone already subscribed is not asked again.
    join(ctx, 'k2');
    expect(await sendOptInEmails(ctx, box)).toEqual({ sent: 0, failed: 0 });
  });

  it('does nothing after seven days, for forged links or deleted contacts', async () => {
    const ctx = setup();
    join(ctx, 'k1');
    const box = mailbox();
    await sendOptInEmails(ctx, box);
    const token = tokenOf(box.sent[0]);
    const ann = findContactByEmail(ctx, 'ann@mail.example');
    if (ann === null) throw new Error('no contact');
    expect(confirmOptIn(ctx, `${token}x`)).toBe(false);
    expect(confirmOptIn(ctx, 'nope')).toBe(false);
    const unsub = signTrackingToken(ctx, {
      kind: 'unsubscribe',
      contactId: ann.id,
      messageId: 'm',
    });
    expect(confirmOptIn(ctx, unsub)).toBe(false);
    // A confirm link is never mistaken for an unsubscribe or a click.
    expect(recordTrackingHit(ctx, token)).toBeNull();
    // Clicked within the week but collected later still counts by when it was clicked.
    ctx.advance(8 * DAY);
    expect(confirmOptIn(ctx, token)).toBe(false);
    expect(getSubscription(ctx, ann.id, 'email')).toBeNull();
    expect(confirmOptIn(ctx, token, new Date(Date.parse('2026-12-09T00:00:00.000Z')))).toBe(true);

    // Unsent requests older than a week are not emailed.
    join(ctx, 'k3', 'bo@mail.example');
    ctx.advance(8 * DAY);
    expect(await sendOptInEmails(ctx, box)).toEqual({ sent: 0, failed: 0 });

    join(ctx, 'k4', 'cy@mail.example');
    await sendOptInEmails(ctx, box);
    const cy = findContactByEmail(ctx, 'cy@mail.example');
    if (cy === null) throw new Error('no contact');
    eraseContact(ctx, cy.id, erasureConfirmation(cy));
    expect(confirmOptIn(ctx, tokenOf(box.sent.at(-1)))).toBe(false);
  });

  it('retries failed sends and skips addresses that can’t be emailed', async () => {
    const ctx = setup();
    join(ctx, 'k1');
    expect(await sendOptInEmails(ctx, mailbox(true))).toEqual({ sent: 0, failed: 1 });
    expect(await sendOptInEmails(ctx, mailbox())).toEqual({ sent: 1, failed: 0 });

    createContact(ctx, { email: 'bo@mail.example' });
    suppress(ctx, 'email', 'bo@mail.example', 'hard_bounce');
    join(ctx, 'k2', 'bo@mail.example');
    expect(await sendOptInEmails(ctx, mailbox())).toEqual({ sent: 0, failed: 1 });
    expect(await sendOptInEmails(ctx, mailbox())).toEqual({ sent: 0, failed: 0 });
    const row = ctx.db
      .prepare(
        'SELECT send_error FROM opt_in_requests WHERE sent_at IS NOT NULL AND send_error IS NOT NULL',
      )
      .get() as { send_error: string };
    expect(row.send_error).toContain('do-not-send');
  });

  it('needs a public address for the link and business details', async () => {
    const noAddress = setup(null);
    join(noAddress, 'k1');
    expect(await sendOptInEmails(noAddress, mailbox())).toEqual({ sent: 0, failed: 1 });
    const blank = makeCtx();
    // Nothing waiting: nothing to do, even before the business details are filled in.
    expect(await sendOptInEmails(blank, mailbox())).toEqual({ sent: 0, failed: 0 });
    requestOptIn(blank, createContact(blank, { email: 'b@mail.example' }).id, 'news');
    await expect(sendOptInEmails(blank, mailbox())).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(getForm(noAddress, 'news').doubleOptIn).toBe(true);
  });
});
