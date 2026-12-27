import { describe, expect, it } from 'vitest';
import {
  addedLengths,
  availableSlots,
  bookingPapers,
  bookSlot,
  cancelBooking,
  changeMembership,
  changeVisits,
  chargeNoShow,
  createBookingPage,
  createContact,
  createGiftCard,
  createInvoice,
  createPaymentLink,
  createProduct,
  fillWaits,
  getForm,
  getInvoice,
  giftCards,
  issueInvoice,
  joinWaitingList,
  listBookingCards,
  listInvoices,
  listPrepaid,
  listTasks,
  listWaits,
  markNoShow,
  noteRelayCan,
  paymentsOnWay,
  payTypes,
  periodOf,
  portalView,
  preparePayLinks,
  priceFor,
  publishBookingPages,
  receiveRelayBooking,
  remindPacks,
  rescheduleBooking,
  runBookingCards,
  saveBookingMore,
  saveContractTemplate,
  saveOffer,
  savePayWays,
  savePriceList,
  saveRelayConnection,
  saveSettings,
  saveStripeAccount,
  sellOffer,
  sellOnline,
  sendBookingEmails,
  sendBookingPapers,
  sendGiftCards,
  stopGiftCard,
  submitForm,
  syncOnlinePayments,
  syncStripePayments,
  useGiftCard,
  type BookingMoreInput,
} from '../src/index.js';
import { mailbox, pretendStripe } from './batch4Forms.stripe.js';
import { makeCtx } from './helpers.js';

const HOUR = 3_600_000;
const NOTHING: BookingMoreInput = {
  addOns: [],
  waiting: false,
  templateId: null,
  noShowFee: null,
  freeCancelHours: 24,
};

/** Thursday 3 December 2026, eight in the morning in London. */
function shop() {
  const ctx = makeCtx();
  ctx.advance(8 * HOUR);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
    publicBaseUrl: 'https://relay.example/s/site',
  });
  const stripe = pretendStripe(() => ctx.now());
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  noteRelayCan(ctx, { can: ['cards', 'pays'] });
  const page = createBookingPage(ctx, {
    title: 'Cut',
    durationMinutes: 60,
    noticeMinutes: 0,
    availability: { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
  });
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
  const book = (day: string, time: string, email = 'ann@x.com', more = {}) =>
    bookSlot(ctx, {
      page: page.id,
      start: `${day}T${time}:00.000Z`,
      name: 'Ann B',
      email,
      ...more,
    });
  return { ctx, stripe, page, ann, book, post: mailbox() };
}
/** A relay that remembers what it was sent. */
function relay(ctx: ReturnType<typeof makeCtx>) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'site-1234567890abcdef',
    pullKey: 'k'.repeat(43),
  });
  const fetchImpl = ((url: string, init: RequestInit) => {
    sent.push({ path: new URL(url).pathname, body: JSON.parse(init.body as string) as never });
    return Promise.resolve(new Response('{"missing":[]}'));
  }) as typeof fetch;
  return { sent, fetchImpl };
}

describe('several services in one booking', () => {
  it('books one visit with the right length, and offers only times that are long enough', async () => {
    const { ctx, page, book } = shop();
    const addOns = [
      { name: 'Colour', minutes: 60, price: 30 },
      { name: 'Beard', minutes: 20, price: 0 },
    ];
    saveBookingMore(ctx, page.id, { ...NOTHING, addOns });
    expect(addedLengths(addOns)).toEqual([30, 60, 90]);
    const b = book('2026-12-04', '09:00', 'ann@x.com', { addOns: ['Colour'] });
    expect(b).toMatchObject({ title: 'Cut + Colour', endsAt: '2026-12-04T11:00:00.000Z' });
    expect(b.addOns).toEqual([addOns[0]]);
    expect(() => book('2026-12-04', '10:00', 'bo@x.com')).toThrow('no longer free');
    // Two hours do not fit after eleven.
    expect(() => book('2026-12-07', '11:00', 'bo@x.com', { addOns: ['Colour'] })).toThrow('free');
    expect(() => book('2026-12-07', '09:00', 'bo@x.com', { addOns: ['Nails'] })).toThrow(
      'not offered',
    );
    expect(rescheduleBooking(ctx, b.id, '2026-12-07T10:00:00.000Z').endsAt).toBe(
      '2026-12-07T12:00:00.000Z',
    );
    const net = relay(ctx);
    await publishBookingPages(ctx, net.fetchImpl);
    const [p] = net.sent[0]?.body.pages as { addOns: unknown; slots: { start: string; rooms?: unknown }[] }[]; // prettier-ignore
    expect(p?.addOns).toEqual([
      { name: 'Colour', minutes: 60, price: '£30.00' },
      { name: 'Beard', minutes: 20, price: null },
    ]);
    const room = (start: string) => p?.slots.find((s) => s.start.startsWith(start))?.rooms;
    expect(room('2026-12-08T09')).toEqual({ '': 90 });
    expect(room('2026-12-08T10')).toEqual({ '': 60 });
    expect(room('2026-12-08T11')).toBeUndefined();
    receiveRelayBooking(ctx, { slug: 'cut', start: '2026-12-08T09:00:00.000Z', name: 'Cy', email: 'cy@x.com', addOns: ['Colour', 'gone'] }, 'r1'); // prettier-ignore
    expect(availableSlots(ctx, page.id).some((s) => s.start.startsWith('2026-12-08T10'))).toBe(
      false,
    );
  });
});

describe('a waiting list', () => {
  it('gives a time that comes free to the first in line, without anyone doing anything', async () => {
    const { ctx, page, book, post } = shop();
    const day = '2026-12-04';
    const [first] = ['09:00', '10:00', '11:00'].map((t, i) => book(day, t, `p${String(i)}@x.com`));
    saveBookingMore(ctx, page.id, { ...NOTHING, waiting: true });
    const wait = (name: string, part: string) => {
      receiveRelayBooking(ctx, { slug: 'cut', name, email: `${name}@x.com`, wait: { day, part } }, name); // prettier-ignore
    };
    wait('late', 'afternoon');
    wait('bo', 'morning');
    wait('cy', 'any');
    wait('bo', 'morning');
    expect(listWaits(ctx).map((w) => w.name)).toEqual(['late', 'bo', 'cy']);
    expect(fillWaits(ctx)).toEqual([]);
    cancelBooking(ctx, first?.id ?? '', { by: 'customer' });
    const [b] = fillWaits(ctx);
    expect(b).toMatchObject({ name: 'bo', startsAt: first?.startsAt });
    await sendBookingEmails(ctx, post);
    expect(post.sent.find((m) => m.to === 'bo@x.com')?.text).toContain('one did');
    cancelBooking(ctx, b?.id ?? '');
    expect(fillWaits(ctx).map((x) => x.name)).toEqual(['cy']);
    ctx.advance(48 * HOUR);
    fillWaits(ctx);
    expect(listWaits(ctx)).toEqual([]);
  });

  it('refuses a day that is no day', () => {
    const { ctx, page } = shop();
    expect(() =>
      joinWaitingList(ctx, {
        page: page.id,
        name: 'A',
        email: 'a@x.com',
        day: 'soon',
        part: 'any',
      }),
    ).toThrow('day');
  });
});

describe('a paper to sign before the visit', () => {
  it('is sent after booking, asked for again, and counts for the next booking', async () => {
    const { ctx, page, book, post } = shop();
    const net = relay(ctx);
    const t = saveContractTemplate(ctx, {
      name: 'Waiver',
      sections: [{ title: 'Risk', body: 'I know the risks.' }],
    });
    saveBookingMore(ctx, page.id, { ...NOTHING, templateId: t.id });
    const b = book('2026-12-07', '09:00');
    const run = () => sendBookingPapers(ctx, post, net.fetchImpl);
    expect(await run()).toEqual({ sent: 1, reminded: 0, problems: [] });
    expect(post.sent.at(-1)?.subject).toContain('Please sign');
    expect(bookingPapers(ctx)[b.id]).toMatchObject({ signed: false });
    expect((await run()).reminded).toBe(0);
    ctx.advance(25 * HOUR);
    expect((await run()).reminded).toBe(1);
    expect(post.sent.at(-1)?.text).toContain('https://relay.example/s/site-1234567890abcdef/sign/');
    expect((await run()).reminded).toBe(0);
    ctx.db.prepare("UPDATE written_contracts SET status = 'signed'").run();
    const c = book('2026-12-09', '09:00');
    expect((await run()).sent).toBe(0);
    expect(bookingPapers(ctx)[c.id]).toMatchObject({ signed: true });
  });
});

describe('a fee for not showing up', () => {
  const ready = async () => {
    const t = shop();
    saveBookingMore(t.ctx, t.page.id, { ...NOTHING, noShowFee: 25 });
    const b = t.book('2026-12-04', '09:00');
    const run = () => runBookingCards(t.ctx, t.post, t.stripe.fetchImpl);
    expect((await run()).asked).toBe(1);
    t.stripe.saveCard();
    expect((await run()).saved).toBe(1);
    const charge = () => chargeNoShow(t.ctx, t.post, b.id, t.stripe.fetchImpl);
    return { ...t, b, run, charge };
  };

  it('is charged once, only after a person says so, with the agreed words kept', async () => {
    const { ctx, b, run, charge, stripe, post } = await ready();
    const words = listBookingCards(ctx)[0]?.consent ?? '';
    expect(words).toContain('charge this card £25.00, once, if I do not come');
    expect(stripe.sessions[0]?.params['custom_text[submit][message]']).toBe(words);
    expect(() => markNoShow(ctx, b.id, true)).toThrow('not started');
    ctx.advance(26 * HOUR);
    await run();
    expect(stripe.charged()).toHaveLength(0);
    await expect(charge()).rejects.toThrow('First say');
    expect(markNoShow(ctx, b.id, true).noShowAt).not.toBeNull();
    stripe.next.push('lost');
    await expect(charge()).rejects.toThrow('Could not reach');
    await run();
    expect((await charge()).status).toBe('charged');
    expect(stripe.charged()).toHaveLength(1);
    expect(getInvoice(ctx, listBookingCards(ctx)[0]?.invoiceId ?? '')).toMatchObject({
      status: 'paid',
      totalCents: 2500,
    });
    expect(post.sent.at(-1)?.text).toContain(words);
    expect(() => markNoShow(ctx, b.id, false)).toThrow('was charged');
  });

  it('forgets the card after the visit, and says when the bank refuses', async () => {
    const { ctx, b, run, charge, stripe } = await ready();
    ctx.advance(26 * HOUR);
    markNoShow(ctx, b.id, true);
    stripe.next.push('card_declined');
    expect(await charge()).toMatchObject({
      status: 'failed',
      problem: expect.any(String) as string,
    });
    ctx.advance(15 * 24 * HOUR);
    await run();
    await expect(charge()).rejects.toThrow('forgotten');
    expect(ctx.db.prepare('SELECT count(*) FROM cards_to_forget').pluck().get()).toBe(1);
  });

  it('is free to cancel in time', async () => {
    const { ctx, b, run, charge } = await ready();
    ctx.db.prepare('UPDATE booking_more SET free_cancel_hours = 1').run();
    cancelBooking(ctx, b.id, { by: 'customer' });
    await expect(charge()).rejects.toThrow('First say');
    await run();
    expect(listBookingCards(ctx)[0]?.status).toBe('over');
  });
});

describe('packs and memberships', () => {
  it('counts a pack down to zero, and gives a cancelled visit back', async () => {
    const { ctx, page, ann, book, post } = shop();
    const o = saveOffer(ctx, { kind: 'pack', name: '3 cuts', price: 90, visits: 3, validDays: 60, pageIds: [page.id] }); // prettier-ignore
    const p = sellOffer(ctx, { offerId: o.id, contactId: ann.id, paidBy: 'cash' });
    expect(p).toMatchObject({ left: 3, status: 'active', endsOn: '2027-02-01' });
    expect(getInvoice(ctx, p.invoiceId ?? '').status).toBe('paid');
    const b = book('2026-12-04', '09:00');
    await sendBookingEmails(ctx, post);
    expect(post.sent.at(-1)?.text).toContain('Paid with your 3 cuts: 2 of 3 visits left');
    const left = () => listPrepaid(ctx, ann.id)[0]?.left;
    cancelBooking(ctx, b.id);
    expect(left()).toBe(3);
    book('2026-12-04', '10:00');
    expect(changeVisits(ctx, p.saleId, 1).left).toBe(1);
    expect(changeVisits(ctx, p.saleId, -1).left).toBe(2);
    expect(() => changeVisits(ctx, p.saleId, -1)).toThrow('by hand');
    changeVisits(ctx, p.saleId, 1);
    expect(await remindPacks(ctx, post)).toBe(1);
    expect(await remindPacks(ctx, post)).toBe(0);
    book('2026-12-07', '09:00');
    expect(left()).toBe(0);
    book('2026-12-08', '09:00');
    expect(portalView(ctx, ann.id).prepaid[0]?.left).toContain('0 of 3');
    expect(() => changeVisits(ctx, p.saleId, 1)).toThrow('No visits');
  });

  it('gives a member new visits each month and member prices, until it stops', () => {
    const { ctx, ann, book } = shop();
    const oil = createProduct(ctx, { name: 'Oil', unitPrice: 20 });
    const list = savePriceList(ctx, { name: 'Members', currency: 'GBP', prices: [{ productId: oil.id, unitPrice: 15 }] }); // prettier-ignore
    const o = saveOffer(ctx, { kind: 'membership', name: 'Club', price: 40, visits: 1, unit: 'month', priceListId: list.id }); // prettier-ignore
    const m = sellOffer(ctx, { offerId: o.id, contactId: ann.id });
    expect(m).toMatchObject({
      left: 1,
      renewsOn: '2027-01-03',
      recurringId: expect.any(String) as string,
    });
    const price = () => priceFor(ctx, { productId: oil.id, quantity: 1, contactId: ann.id }).unitPriceCents; // prettier-ignore
    expect(price()).toBe(1500);
    book('2026-12-04', '09:00');
    expect(listPrepaid(ctx, ann.id)[0]?.left).toBe(0);
    expect(listPrepaid(ctx, ann.id, '2027-01-03')[0]?.left).toBe(1);
    expect(changeMembership(ctx, m.saleId, 'pause').status).toBe('paused');
    expect(price()).toBe(2000);
    expect(changeMembership(ctx, m.saleId, 'resume').status).toBe('active');
    expect(changeMembership(ctx, m.saleId, 'stop').endsOn).toBe('2027-01-02');
    ctx.advance(40 * 24 * HOUR);
    expect(listPrepaid(ctx, ann.id)[0]?.status).toBe('ended');
    expect(price()).toBe(2000);
    expect(periodOf('2026-01-31', 'month', '2026-03-05')).toEqual(['2026-02-28', '2026-03-31']);
  });

  it('is joined and paid online', async () => {
    const { ctx, stripe } = shop();
    const buy = async (offerId: string, answers: Record<string, string>) => {
      const formId = sellOnline(ctx, offerId).formId ?? '';
      await preparePayLinks(ctx, stripe.fetchImpl);
      const ref = `ref-${offerId.slice(-12)}-0123456789`;
      submitForm(ctx, formId, { first_name: 'Di', email: 'di@x.com', _pay: ref, ...answers }, { key: ref }); // prettier-ignore
      const price = ctx.db.prepare('SELECT link_id, l.cents FROM pay_links l JOIN online_prices p ON p.id = l.price_id WHERE p.form_id = ?').get(formId) as { link_id: string; cents: number }; // prettier-ignore
      ctx.advance(1000);
      stripe.pay(price.link_id, price.cents, 'gbp', ref);
      await syncOnlinePayments(ctx, null, stripe.fetchImpl);
      return formId;
    };
    const club = saveOffer(ctx, { kind: 'membership', name: 'Club', price: 40, visits: 1, unit: 'month' }); // prettier-ignore
    const formId = await buy(club.id, {});
    expect(getForm(ctx, formId).name).toBe('Buy: Club');
    const [m] = listPrepaid(ctx, null);
    expect(m).toMatchObject({ name: 'Club', left: 1, contactName: 'Di' });
    expect(listInvoices(ctx, {}).map((i) => i.status)).toEqual(['paid']);
    const gift = saveOffer(ctx, { kind: 'gift', name: 'Gift 50', price: 50, validDays: null });
    await buy(gift.id, { gift_name: 'Eve', gift_email: 'eve@x.com', gift_day: '2026-12-24', gift_message: 'Merry!' }); // prettier-ignore
    expect(giftCards(ctx)).toMatchObject({
      cards: [{ toName: 'Eve', toEmail: 'eve@x.com', sendOn: '2026-12-24', leftCents: 5000 }],
      owed: { GBP: 5000 },
    });
    expect(listInvoices(ctx, {})).toHaveLength(1);
  });
});

describe('gift cards', () => {
  it('are sent on their day and used in parts', async () => {
    const { ctx, ann, post } = shop();
    const c = createGiftCard(ctx, { amount: 50, contactId: ann.id, toName: 'Eve', toEmail: 'eve@x.com', message: 'Merry!', sendOn: '2026-12-05' }); // prettier-ignore
    expect(await sendGiftCards(ctx, post)).toBe(0);
    ctx.advance(48 * HOUR);
    expect(await sendGiftCards(ctx, post)).toBe(1);
    expect(await sendGiftCards(ctx, post)).toBe(0);
    expect(post.sent[0]).toMatchObject({ to: 'eve@x.com' });
    expect(post.sent[0]?.text).toContain(c.code);
    const invoice = (price: number) =>
      issueInvoice(ctx, createInvoice(ctx, { contactId: ann.id, lines: [{ name: 'Cut', quantity: 1, unitPrice: price }] }).id); // prettier-ignore
    const typed = c.code.toLowerCase().replaceAll('-', ' ');
    expect(useGiftCard(ctx, invoice(30).id, typed)).toMatchObject({ status: 'paid' });
    expect(giftCards(ctx).cards[0]?.leftCents).toBe(2000);
    expect(useGiftCard(ctx, invoice(30).id, typed)).toMatchObject({ balanceCents: 1000 });
    expect(() => useGiftCard(ctx, invoice(30).id, typed)).toThrow('Nothing is left');
    expect(() => useGiftCard(ctx, invoice(30).id, 'nope')).toThrow('No gift card');
    stopGiftCard(ctx, c.id, true);
    expect(() => useGiftCard(ctx, invoice(30).id, typed)).toThrow('stopped');
  });
});

describe('more ways to pay an invoice', () => {
  it('keeps a tip apart, shows a bank payment on its way, and opens the invoice again', async () => {
    const { ctx, ann, stripe } = shop();
    savePayWays(ctx, { bank: true, later: true, laterFrom: 50, tips: [10] });
    const link = async () => {
      const made = createInvoice(ctx, { contactId: ann.id, lines: [{ name: 'Cut', quantity: 1, unitPrice: 40 }] }); // prettier-ignore
      const inv = await createPaymentLink(ctx, made.id, stripe.fetchImpl);
      const [id, l] = [...stripe.links].at(-1) ?? ['', null];
      return { inv, id, params: l?.params ?? {} };
    };
    expect(payTypes(null, 1, 'GBP')).toBeNull();
    expect(payTypes({ bank: true, later: true, laterFrom: 50, tips: [] }, 5000, 'EUR')).toEqual(['card', 'sepa_debit', 'klarna']); // prettier-ignore
    const a = await link();
    expect(a.params).toMatchObject({
      'payment_method_types[1]': 'bacs_debit',
      'optional_items[0][quantity]': '1',
    });
    expect(a.params['payment_method_types[2]']).toBeUndefined();
    const sync = () => syncStripePayments(ctx, stripe.fetchImpl);
    stripe.pay(a.id, 4400, 'gbp');
    await sync();
    await sync();
    expect(getInvoice(ctx, a.inv.id)).toMatchObject({ status: 'paid', paidCents: 4000 });
    expect(ctx.db.prepare('SELECT amount_cents FROM tips').pluck().all()).toEqual([400]);
    const b = await link();
    const s = Object.assign(stripe.pay(b.id, 4000, 'gbp'), {
      payment_status: 'unpaid',
      payment_intent: { status: 'processing' },
    });
    await sync();
    expect(paymentsOnWay(ctx)).toMatchObject([{ invoiceId: b.inv.id, cents: 4000 }]);
    s.payment_intent = { status: 'requires_payment_method' };
    await sync();
    await sync();
    expect(paymentsOnWay(ctx)).toEqual([]);
    expect(getInvoice(ctx, b.inv.id)).toMatchObject({ status: 'open', paymentLinkUrl: null });
    expect(listTasks(ctx).items.filter((x) => x.title.includes('did not go through'))).toHaveLength(1); // prettier-ignore
  });
});
