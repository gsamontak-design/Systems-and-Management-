import { describe, expect, it } from 'vitest';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { suppress } from '../src/channels/consent.js';
import { listTasks } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import {
  createInvoice,
  getInvoice,
  issueInvoice,
  listInvoices,
  recordPayment,
  sendPaymentReminder,
} from '../src/revenue/invoices.js';
import { createProduct, updateProduct } from '../src/revenue/products.js';
import { createQuote, decideQuote, sendQuote } from '../src/revenue/quotes.js';
import {
  billRecurringInvoices,
  cancelRecurringInvoice,
  createRecurringInvoice,
  getRecurringInvoice,
  listRecurringInvoices,
  pauseRecurringInvoice,
  periodDate,
  recurringRevenue,
  resumeRecurringInvoice,
  updateRecurringInvoice,
} from '../src/revenue/recurring.js';
import { ActionRegistry } from '../src/workflows/actions.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('mailbox down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const flowers = createProduct(ctx, { name: 'Weekly flowers', unitPrice: 40 });
  return { ctx, ann, flowers };
}

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

const types = (ctx: TestCtx, id: string) => contactTimeline(ctx, id).items.map((e) => e.type);

describe('billing dates', () => {
  it('keeps the day of the month, and month ends stay month ends', () => {
    expect(periodDate('2026-01-31', 'month', 1, 1)).toBe('2026-02-28');
    expect(periodDate('2026-01-31', 'month', 1, 2)).toBe('2026-03-31');
    expect(periodDate('2028-01-31', 'month', 1, 1)).toBe('2028-02-29');
    expect(periodDate('2026-11-15', 'month', 3, 1)).toBe('2027-02-15');
    expect(periodDate('2024-02-29', 'year', 1, 1)).toBe('2025-02-28');
    expect(periodDate('2026-12-03', 'week', 2, 3)).toBe('2027-01-14');
    expect(periodDate('2026-12-03', 'month', 1, 0)).toBe('2026-12-03');
  });
});

describe('recurring invoices', () => {
  it('bills each period once, emails it, and moves to the next date', async () => {
    const { ctx, ann, flowers } = setup();
    const mail = mailbox();
    const sub = createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ productId: flowers.id, quantity: 1 }],
      unit: 'month',
    });
    expect(sub).toMatchObject({
      name: 'Subscription',
      status: 'active',
      nextDate: '2026-12-03',
      amountCents: 4000,
      monthlyCents: 4000,
      description: '£40.00 every month',
      autoSend: true,
      dueDays: 7,
    });
    const first = await billRecurringInvoices(ctx, mail);
    expect(first.problems).toEqual([]);
    expect(first.billed).toHaveLength(1);
    const inv = getInvoice(ctx, first.billed[0]?.id ?? '');
    expect(inv).toMatchObject({
      status: 'open',
      subscriptionId: sub.id,
      period: '2026-12-03',
      totalCents: 4000,
      dueDate: '2026-12-10',
      notes: 'Subscription, period from 3 Dec 2026.',
    });
    expect(inv.sentAt).not.toBeNull();
    expect(mail.sent).toHaveLength(1);
    expect(getRecurringInvoice(ctx, sub.id).nextDate).toBe('2027-01-03');
    // Running again the same day bills nothing.
    expect((await billRecurringInvoices(ctx, mail)).billed).toHaveLength(0);
    // A price change applies from the next invoice.
    updateProduct(ctx, flowers.id, { unitPrice: 45 });
    ctx.advance(31 * DAY);
    const second = await billRecurringInvoices(ctx, null);
    expect(second.billed.map((i) => [i.period, i.totalCents])).toEqual([['2027-01-03', 4500]]);
    expect(mail.sent).toHaveLength(1);
    expect(types(ctx, ann.id)).toEqual(
      expect.arrayContaining(['subscription.created', 'subscription.billed', 'invoice.issued']),
    );
  });

  it('catches up missed periods, stops at the end date, and reports email failures', async () => {
    const { ctx, ann } = setup();
    const sub = createRecurringInvoice(ctx, {
      contactId: ann.id,
      name: 'Office plants',
      lines: [{ name: 'Plant care', unitPrice: 10, quantity: 1 }],
      unit: 'week',
      endDate: '2026-12-24',
      notes: 'Thank you!',
    });
    expect(sub.name).toBe('Office plants');
    ctx.advance(30 * DAY);
    const run = await billRecurringInvoices(ctx, mailbox(true));
    expect(run.billed.map((i) => i.period)).toEqual([
      '2026-12-03',
      '2026-12-10',
      '2026-12-17',
      '2026-12-24',
    ]);
    expect(run.billed[0]?.notes).toBe('Thank you!');
    expect(run.problems).toHaveLength(4);
    expect(run.problems[0]?.message).toContain('was made but not emailed');
    expect(getRecurringInvoice(ctx, sub.id)).toMatchObject({ status: 'ended', nextDate: null });
    expect(recurringRevenue(ctx)).toEqual([]);
  });

  it('pauses, skips the missed periods when resumed, and can be cancelled', async () => {
    const { ctx, ann } = setup();
    const sub = createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'Vase hire', unitPrice: 12, quantity: 2 }],
      unit: 'month',
      startDate: '2026-12-10',
      autoSend: false,
    });
    expect(sub.name).toBe('Vase hire');
    expect(pauseRecurringInvoice(ctx, sub.id).status).toBe('paused');
    ctx.advance(70 * DAY);
    expect((await billRecurringInvoices(ctx, mailbox())).billed).toHaveLength(0);
    expect(resumeRecurringInvoice(ctx, sub.id)).toMatchObject({
      status: 'active',
      nextDate: '2027-03-10',
    });
    expect(updateRecurringInvoice(ctx, sub.id, { name: 'Vases', dueDays: 3 }).name).toBe('Vases');
    expect(updateRecurringInvoice(ctx, sub.id, { endDate: '2027-01-31' })).toMatchObject({
      status: 'ended',
      nextDate: null,
    });
    expect(err(() => updateRecurringInvoice(ctx, sub.id, { name: 'x' })).message).toContain(
      'ended',
    );
    expect(err(() => pauseRecurringInvoice(ctx, sub.id)).code).toBe('CONFLICT');
    expect(err(() => resumeRecurringInvoice(ctx, sub.id)).code).toBe('CONFLICT');
    expect(cancelRecurringInvoice(ctx, sub.id).status).toBe('ended');

    const other = createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'Wreath', unitPrice: 30, quantity: 1 }],
      unit: 'year',
      every: 1,
    });
    expect(other.monthlyCents).toBe(250);
    expect(resumeRecurringInvoice(ctx, other.id).nextDate).toBe(other.nextDate);
    const cancelled = cancelRecurringInvoice(ctx, other.id);
    expect(cancelled).toMatchObject({ status: 'cancelled', nextDate: null });
    expect(cancelled.cancelledAt).not.toBeNull();
    expect(err(() => updateRecurringInvoice(ctx, other.id, {})).message).toContain('cancelled');
    expect(types(ctx, ann.id)).toContain('subscription.cancelled');
    expect(listRecurringInvoices(ctx, { status: 'cancelled' }).map((s) => s.id)).toEqual([
      other.id,
    ]);
    expect(listRecurringInvoices(ctx, { contactId: ann.id })).toHaveLength(2);
  });

  it('pauses a subscription that cannot bill and asks the owner to fix it', async () => {
    const { ctx, ann, flowers } = setup();
    const sub = createRecurringInvoice(ctx, {
      contactId: ann.id,
      lines: [{ productId: flowers.id, quantity: 1 }],
      unit: 'month',
    });
    ctx.db.prepare("UPDATE products SET currency = 'USD' WHERE id = ?").run(flowers.id);
    expect(getRecurringInvoice(ctx, sub.id).amountCents).toBe(0);
    const run = await billRecurringInvoices(ctx, mailbox());
    expect(run.billed).toEqual([]);
    expect(run.problems[0]?.message).toContain('priced in USD');
    expect(getRecurringInvoice(ctx, sub.id).status).toBe('paused');
    expect(listTasks(ctx, { status: 'open' }).items[0]).toMatchObject({
      title: 'Fix the subscription “Subscription”: it could not bill',
      priority: 'high',
    });
  });

  it('checks what it is given', () => {
    const { ctx, ann } = setup();
    const lines = [{ name: 'A', unitPrice: 5, quantity: 1 }];
    const deal = createDeal(ctx, { name: 'D', contactId: ann.id, amount: 5, currency: 'EUR' });
    expect(
      createRecurringInvoice(ctx, { contactId: ann.id, dealId: deal.id, lines, unit: 'month' })
        .currency,
    ).toBe('EUR');
    expect(
      err(() =>
        createRecurringInvoice(ctx, {
          contactId: ann.id,
          lines: [{ name: 'Free', unitPrice: 0, quantity: 1 }],
          unit: 'month',
        }),
      ).message,
    ).toBe('A subscription needs something to pay');
    expect(
      err(() =>
        createRecurringInvoice(ctx, {
          contactId: ann.id,
          lines,
          unit: 'month',
          startDate: '2026-01-01',
        }),
      ).message,
    ).toBe('The start date is in the past');
    expect(
      err(() =>
        createRecurringInvoice(ctx, {
          contactId: ann.id,
          lines,
          unit: 'month',
          startDate: '2027-01-01',
          endDate: '2026-12-31',
        }),
      ).message,
    ).toBe('The end date is before the start date');
    const sub = createRecurringInvoice(ctx, { contactId: ann.id, lines, unit: 'week', every: 2 });
    expect(sub.description).toBe('£5.00 every 2 weeks');
    expect(
      err(() =>
        updateRecurringInvoice(ctx, sub.id, { lines: [{ name: 'F', unitPrice: 0, quantity: 1 }] }),
      ).message,
    ).toBe('A subscription needs something to pay');
    expect(err(() => updateRecurringInvoice(ctx, sub.id, { endDate: '2026-12-01' })).message).toBe(
      'The end date is before the start date',
    );
    expect(
      updateRecurringInvoice(ctx, sub.id, {
        lines: [{ name: 'B', unitPrice: 7, quantity: 1 }],
        autoSend: false,
        notes: null,
      }),
    ).toMatchObject({ amountCents: 700, autoSend: false });
    expect(updateRecurringInvoice(ctx, sub.id, { autoSend: true }).autoSend).toBe(true);
    pauseRecurringInvoice(ctx, sub.id);
    expect(updateRecurringInvoice(ctx, sub.id, { dueDays: 1 }).status).toBe('paused');
    expect(err(() => getRecurringInvoice(ctx, 'nope')).code).toBe('NOT_FOUND');
    expect(recurringRevenue(ctx)).toEqual([{ currency: 'EUR', monthlyCents: 500, count: 1 }]);
  });
});

describe('payment reminders and revenue steps in automations', () => {
  it('reminds about an open invoice, and refuses paid ones', async () => {
    const { ctx, ann } = setup();
    const mail = mailbox();
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: ann.id,
        dueDays: 0,
        lines: [{ name: 'X', unitPrice: 9, quantity: 1 }],
      }).id,
    );
    await sendPaymentReminder(ctx, mail, inv.id);
    expect(mail.sent[0]?.subject).toBe('Reminder: invoice INV-1001 from Bloom');
    expect(mail.sent[0]?.text).toContain('is due on 3 Dec 2026. £9.00 is still to pay.');
    ctx.advance(2 * DAY);
    await sendPaymentReminder(ctx, mail, inv.id);
    expect(mail.sent[1]?.text).toContain('was due on 3 Dec 2026');
    expect(types(ctx, ann.id)).toContain('invoice.reminded');
    recordPayment(ctx, inv.id, { amount: 9, method: 'cash' });
    await expect(sendPaymentReminder(ctx, mail, inv.id)).rejects.toThrow('is paid');
    const loose = issueInvoice(
      ctx,
      createInvoice(ctx, { lines: [{ name: 'Y', unitPrice: 1, quantity: 1 }] }).id,
    );
    await expect(sendPaymentReminder(ctx, mail, loose.id)).rejects.toThrow('no contact');
  });

  it('invoices an accepted quote and chases unpaid invoices from a workflow', async () => {
    const { ctx, ann } = setup();
    const mail = mailbox();
    const registry = registerEmailActions(new ActionRegistry(), mail);
    const step = (name: string, params: Record<string, unknown>, key: string) =>
      registry
        .get(name)
        ?.run(
          { ctx, contactId: ann.id, workflowId: 'w', enrollmentId: 'e', stepKey: key },
          registry.get(name)?.params.parse(params),
        );
    await expect(step('invoice_accepted_quote', {}, 'k0')).rejects.toThrow('no accepted quote');
    const q = createQuote(ctx, {
      title: 'Flowers',
      contactId: ann.id,
      lines: [{ name: 'Wedding', unitPrice: 500, quantity: 1 }],
    });
    await sendQuote(ctx, mail, q.id);
    decideQuote(ctx, q.id, { decision: 'accepted', by: 'Ann' });
    const made = (await step('invoice_accepted_quote', { dueDays: 0 }, 'k1')) as { number: string };
    expect(made.number).toBe('INV-1001');
    expect(mail.sent.map((m) => m.subject)).toContain('Invoice INV-1001 from Bloom');
    // Running the step again gives the same invoice and doesn't email twice.
    expect(await step('invoice_accepted_quote', {}, 'k2')).toEqual(made);
    expect(mail.sent).toHaveLength(2);
    const unsent = createQuote(ctx, {
      title: 'Flowers',
      contactId: ann.id,
      lines: [{ name: 'Extra', unitPrice: 5, quantity: 1 }],
    });
    await sendQuote(ctx, mail, unsent.id);
    decideQuote(ctx, unsent.id, { decision: 'accepted', by: 'Ann' });
    await step('invoice_accepted_quote', { send: false }, 'k3');
    expect(mail.sent).toHaveLength(3);

    expect(await step('remind_unpaid_invoices', {}, 'k4')).toEqual({ reminded: [] });
    ctx.advance(DAY);
    expect(await step('remind_unpaid_invoices', {}, 'k5')).toEqual({ reminded: ['INV-1001'] });
    expect(await step('remind_unpaid_invoices', { overdueOnly: false }, 'k6')).toEqual({
      reminded: ['INV-1002', 'INV-1001'],
    });
    expect(listInvoices(ctx, { contactId: ann.id })).toHaveLength(2);
    suppress(ctx, 'email', 'ann@mail.example', 'manual');
    await expect(step('remind_unpaid_invoices', {}, 'k7')).rejects.toThrow("Can't email");
  });
});
