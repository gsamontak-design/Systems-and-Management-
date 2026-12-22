import { describe, expect, it } from 'vitest';
import { listTasks } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import { contactTimeline } from '../src/events/events.js';
import { noteRelayCan } from '../src/relay/relayCan.js';
import {
  askForCard,
  listCardAgreements,
  stopCardAgreement,
  stopCardByToken,
} from '../src/revenue/cardAgreements.js';
import { listCardCharges, retryCardCharge, runCardPayments } from '../src/revenue/cardCharges.js';
import {
  getInvoice,
  listInvoices,
  listPayments,
  recordPayment,
  voidInvoice,
} from '../src/revenue/invoices.js';
import {
  billRecurringInvoices,
  cancelRecurringInvoice,
  createRecurringInvoice,
  updateRecurringInvoice,
} from '../src/revenue/recurring.js';
import { refundPayment } from '../src/revenue/refunds.js';
import { createPaymentLink, saveStripeAccount } from '../src/revenue/stripe.js';
import { saveSettings } from '../src/settings/settings.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { mailbox, pretendStripe } from './batch4Forms.stripe.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup(options: { relay?: boolean; autoSend?: boolean } = {}) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
    publicBaseUrl: 'https://relay.example/s/site',
  });
  const stripe = pretendStripe(() => ctx.now());
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  if (options.relay !== false) noteRelayCan(ctx, { can: ['cards'] });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const sub = createRecurringInvoice(ctx, {
    contactId: ann.id,
    name: 'Monthly flowers',
    unit: 'month',
    every: 1,
    autoSend: options.autoSend ?? true,
    lines: [{ name: 'Flowers', quantity: 1, unitPrice: 40 }],
  });
  const post = mailbox();
  const ask = (maxAmount = 50) =>
    askForCard(ctx, post, { recurringId: sub.id, maxAmount }, stripe.fetchImpl);
  const run = () => runCardPayments(ctx, post, stripe.fetchImpl);
  /** Saved the card, got the first invoice, and it is due. */
  const due = async () => {
    await ask();
    stripe.saveCard();
    await run();
    ctx.advance(1000);
    await billRecurringInvoices(ctx, post);
    ctx.advance(8 * DAY);
    const [inv] = listInvoices(ctx, { contactId: ann.id });
    if (inv === undefined) throw new Error('no invoice');
    return inv;
  };
  const types = () => contactTimeline(ctx, ann.id).items.map((e) => e.type);
  const tasks = () => listTasks(ctx).items.map((t) => t.title);
  return { ctx, stripe, ann, sub, post, ask, run, due, types, tasks };
}

describe('agreeing to automatic card payments', () => {
  it('keeps the exact words the customer saw, when they agreed, and never the card', async () => {
    const t = setup();
    const asked = await t.ask();
    expect(asked).toMatchObject({ status: 'asked', maxCents: 5000, agreedAt: null });
    expect(asked.consent).toContain('at most £50.00 for each invoice, one invoice every month');
    const page = t.stripe.sessions[0];
    expect(page?.params).toMatchObject({
      mode: 'setup',
      'payment_method_types[0]': 'card',
      'custom_text[submit][message]': asked.consent,
    });
    expect(t.post.sent[0]?.text).toContain(page?.url);
    expect(await t.run()).toEqual({ saved: 0, problems: [] });

    t.stripe.saveCard();
    const at = t.ctx.now().toISOString().slice(0, 19);
    expect(await t.run()).toEqual({ saved: 1, problems: [] });
    const [on] = listCardAgreements(t.ctx, t.sub.id);
    expect(on).toMatchObject({
      status: 'active',
      cardLabel: 'Visa ending 4242',
      consent: asked.consent,
    });
    expect(on?.agreedAt?.slice(0, 19)).toBe(at);
    expect(t.types()).toContain('card.saved');
    expect(JSON.stringify(exportContactData(t.ctx, t.ann.id))).toContain('Monthly flowers');
    expect(() => t.ctx.db.prepare("UPDATE card_agreements SET consent = 'other'").run()).toThrow(
      /can not change/,
    );
  });

  it('refuses when it could not be done honestly', async () => {
    await expect(setup({ relay: false }).ask()).rejects.toThrow(/relay/i);
    await expect(setup({ autoSend: false }).ask()).rejects.toThrow(/by email/);
    const t = setup();
    await expect(t.ask(39)).rejects.toThrow(/£40\.00/);
    cancelRecurringInvoice(t.ctx, t.sub.id);
    await expect(t.ask()).rejects.toThrow(/stopped/);
    expect(t.stripe.sessions).toHaveLength(0);
    expect(t.post.sent).toHaveLength(0);
  });

  it('lets a new link replace the old one, and forgets the card that was replaced', async () => {
    const t = setup();
    await t.ask();
    const second = await t.ask();
    expect(
      listCardAgreements(t.ctx, t.sub.id)
        .map((a) => a.status)
        .sort(),
    ).toEqual(['asked', 'stopped']);
    t.stripe.saveCard('pm_old');
    await t.run();
    await t.ask();
    t.stripe.saveCard('pm_new');
    await t.run();
    await t.run();
    expect(t.stripe.detached).toEqual(['pm_old']);
    expect(listCardAgreements(t.ctx).find((a) => a.id === second.id)?.stoppedBy).toBe('new card');
  });

  it('notes a link that ran out', async () => {
    const t = setup();
    await t.ask();
    const page = t.stripe.sessions[0];
    if (page !== undefined) page.status = 'expired';
    await t.run();
    expect(listCardAgreements(t.ctx)[0]?.stoppedBy).toBe('no answer');
  });
});

describe('charging the saved card', () => {
  it('tells the customer first, waits for the due day, and charges each invoice once', async () => {
    const t = setup();
    await t.ask();
    t.stripe.saveCard();
    await t.run();
    t.ctx.advance(1000);
    await billRecurringInvoices(t.ctx, t.post);
    const email = t.post.sent.at(-1);
    expect(email?.text).toContain('we charge £40.00 to your Visa ending 4242');
    expect(email?.text).toMatch(/https:\/\/relay\.example\/s\/site\/card\/\S+/);
    await t.run();
    expect(t.stripe.charged()).toHaveLength(0);

    t.ctx.advance(8 * DAY);
    for (let i = 0; i < 3; i++) expect((await t.run()).problems).toEqual([]);
    expect(t.stripe.charged()).toHaveLength(1);
    const [inv] = listInvoices(t.ctx, { contactId: t.ann.id });
    expect(inv?.status).toBe('paid');
    const payments = listPayments(t.ctx, inv?.id ?? '');
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ amountCents: 4000, method: 'stripe' });
    expect(payments[0]?.reference).toMatch(/^pi_/);
  });

  it('counts the money once when the answer got lost or the internet was away', async () => {
    const t = setup();
    const inv = await t.due();
    t.stripe.next.push('down', 'lost');
    expect((await t.run()).problems).toHaveLength(1);
    expect((await t.run()).problems).toHaveLength(1);
    await expect(createPaymentLink(t.ctx, inv.id, t.stripe.fetchImpl)).rejects.toThrow(
      /being charged/,
    );
    expect((await t.run()).problems).toEqual([]);
    expect(t.stripe.charged()).toHaveLength(1);
    expect(listPayments(t.ctx, inv.id)).toHaveLength(1);
  });

  it('finds a payment again when its own note of it is gone, as after a restored backup', async () => {
    const t = setup();
    const inv = await t.due();
    await t.run();
    t.ctx.db.exec(
      "DELETE FROM payments; DELETE FROM card_charges; UPDATE invoices SET status = 'open', paid_cents = 0",
    );
    await t.run();
    expect(t.stripe.charged()).toHaveLength(1);
    expect(listPayments(t.ctx, inv.id)).toHaveLength(1);
  });

  it.each([
    ['card_declined', 'the bank said no'],
    ['authentication_required', 'the bank wants the customer to confirm it'],
  ])(
    'after %s: a pay link for the customer, a task, and no second try by itself',
    async (code, why) => {
      const t = setup();
      const inv = await t.due();
      t.stripe.next.push(code);
      const before = t.post.sent.length;
      await t.run();
      await t.run();
      expect(t.stripe.intents.map((i) => i.status)).toEqual(['canceled']);
      expect(listCardCharges(t.ctx, t.sub.id)).toMatchObject([{ status: 'failed', problem: why }]);
      expect(t.post.sent).toHaveLength(before + 1);
      expect(t.post.sent.at(-1)?.text).toContain(getInvoice(t.ctx, inv.id).paymentLinkUrl);
      expect(t.tasks().filter((x) => x.includes('did not go through'))).toHaveLength(1);
      expect(t.types()).toContain('card.failed');

      const done = await retryCardCharge(t.ctx, inv.id, t.stripe.fetchImpl);
      expect(done.status).toBe('paid');
      expect([...t.stripe.links.values()].map((l) => l.active)).toEqual([false]);
      await expect(retryCardCharge(t.ctx, inv.id, t.stripe.fetchImpl)).rejects.toThrow(/paid/);
    },
  );

  it('does not charge what was already paid on the pay link', async () => {
    const t = setup();
    const inv = await t.due();
    await createPaymentLink(t.ctx, inv.id, t.stripe.fetchImpl);
    const [link] = [...t.stripe.links.keys()];
    t.stripe.pay(link ?? '', 4000, 'GBP');
    await t.run();
    expect(t.stripe.charged()).toHaveLength(0);
    expect(getInvoice(t.ctx, inv.id).status).toBe('paid');
  });

  it('never charges more than was agreed', async () => {
    const t = setup();
    await t.ask();
    t.stripe.saveCard();
    await t.run();
    updateRecurringInvoice(t.ctx, t.sub.id, {
      lines: [{ name: 'Flowers', quantity: 1, unitPrice: 60 }],
    });
    t.ctx.advance(1000);
    await billRecurringInvoices(t.ctx, t.post);
    expect(t.post.sent.at(-1)?.text).not.toContain('we charge');
    t.ctx.advance(8 * DAY);
    await t.run();
    expect(t.stripe.intents).toHaveLength(0);
    expect(listCardCharges(t.ctx, t.sub.id)[0]?.problem).toContain('£50.00');
  });

  it('asks for money back when the invoice was paid another way at the same moment', async () => {
    const t = setup();
    const inv = await t.due();
    t.stripe.next.push('lost');
    await t.run();
    recordPayment(t.ctx, inv.id, { amount: 30, method: 'cash' });
    await t.run();
    expect(getInvoice(t.ctx, inv.id).paidCents).toBe(4000);
    expect(t.tasks().some((x) => x.includes('paid twice: give £30.00 back'))).toBe(true);
  });

  it('drops a try when the invoice was voided before it went out', async () => {
    const t = setup();
    const inv = await t.due();
    t.stripe.next.push('down');
    await t.run();
    voidInvoice(t.ctx, inv.id);
    await t.run();
    expect(t.stripe.intents).toHaveLength(0);
    expect(listCardCharges(t.ctx, t.sub.id)[0]?.status).toBe('failed');
  });

  it('gives money back to the same card', async () => {
    const t = setup();
    const inv = await t.due();
    await t.run();
    const [paid] = listPayments(t.ctx, inv.id);
    const input = { paymentId: paid?.id ?? '', amount: 10, confirm: true } as const;
    await refundPayment(t.ctx, ensureOwnerCtx(t.ctx), input, t.stripe.fetchImpl);
    expect(t.stripe.refunds).toMatchObject([{ payment_intent: paid?.reference, amount: '1000' }]);
  });
});

describe('stopping', () => {
  it('stops at once with the link in the email, also for an invoice already made', async () => {
    const t = setup();
    await t.due();
    const token = /\/card\/(\S+)/.exec(t.post.sent.at(-1)?.text ?? '')?.[1] ?? '';
    stopCardByToken(t.ctx, token);
    stopCardByToken(t.ctx, token);
    expect(() => {
      stopCardByToken(t.ctx, `${token}x`);
    }).toThrow(/genuine/);
    await t.run();
    expect(t.stripe.intents).toHaveLength(0);
    expect(t.stripe.detached).toEqual(['pm_1']);
    expect(listCardAgreements(t.ctx)[0]).toMatchObject({
      status: 'stopped',
      stoppedBy: 'customer',
    });
    expect(t.tasks().filter((x) => x.includes('no longer paid by card'))).toHaveLength(1);
  });

  it('does not send a charge that was waiting when it was stopped', async () => {
    const t = setup();
    await t.due();
    t.stripe.next.push('down');
    await t.run();
    stopCardAgreement(t.ctx, listCardAgreements(t.ctx)[0]?.id ?? '');
    await t.run();
    expect(t.stripe.intents).toHaveLength(0);
  });

  it('ends with the repeat invoice, after its last invoice is paid', async () => {
    const t = setup();
    await t.due();
    cancelRecurringInvoice(t.ctx, t.sub.id);
    await t.run();
    expect(t.stripe.charged()).toHaveLength(1);
    expect(listCardAgreements(t.ctx)[0]?.stoppedBy).toBe('finished');
  });

  it('has Stripe forget the card of someone who is erased', async () => {
    const t = setup();
    await t.ask();
    t.stripe.saveCard();
    await t.run();
    eraseContact(t.ctx, t.ann.id, erasureConfirmation(t.ann));
    await t.run();
    expect(listCardAgreements(t.ctx)).toEqual([]);
    expect(t.stripe.detached).toEqual(['pm_1']);
  });
});
