import { describe, expect, it } from 'vitest';
import {
  askForCard,
  billRecurringInvoices,
  createContact,
  createRecurringInvoice,
  listCardAgreements,
  publishFormStates,
  pullRelay,
  runCardPayments,
  saveSettings,
  saveStripeAccount,
} from '@sam/core';
import { mailbox, pretendStripe } from '../../core/test/batch4Forms.stripe.js';
import { connected } from './batch4Forms.helpers.js';

describe('the page where customers stop automatic card payments', () => {
  it('asks first, then stops the charge that was due', async () => {
    const { ctx, fetchImpl, base, get, send } = await connected();
    saveSettings(ctx, { publicBaseUrl: base });
    const stripe = pretendStripe(() => ctx.now());
    const post = mailbox();
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const sub = createRecurringInvoice(ctx, {
      contactId: ann.id,
      unit: 'month',
      dueDays: 0,
      autoSend: true,
      lines: [{ name: 'Flowers', quantity: 1, unitPrice: 40 }],
    });
    const ask = () =>
      askForCard(ctx, post, { recurringId: sub.id, maxAmount: 40 }, stripe.fetchImpl);
    // Until the relay says it has the page, nobody is asked.
    await expect(ask()).rejects.toThrow(/relay/i);
    await publishFormStates(ctx, fetchImpl);
    await ask();
    expect(stripe.sessions[0]?.params.success_url).toBe(`${base}/card/saved`);
    expect((await get('/card/saved')).text).toContain('your card is saved');
    stripe.saveCard();
    await runCardPayments(ctx, post, stripe.fetchImpl);
    ctx.advance(1000);
    await billRecurringInvoices(ctx, post);

    const link = /\/card\/\S+/.exec(post.sent.at(-1)?.text ?? '')?.[0] ?? '';
    expect((await get(link)).text).toContain('Stop automatic card payments?');
    await pullRelay(ctx, fetchImpl);
    expect(listCardAgreements(ctx)[0]?.status).toBe('active');
    expect((await get(`${link}x`)).status).toBe(400);
    expect((await send(`${link}x`, {})).status).toBe(400);
    expect((await send(link, {})).text).toContain('We got it');
    await pullRelay(ctx, fetchImpl);
    expect(listCardAgreements(ctx)[0]).toMatchObject({ status: 'stopped', stoppedBy: 'customer' });
    await runCardPayments(ctx, post, stripe.fetchImpl);
    expect(stripe.intents).toHaveLength(0);
  });
});
