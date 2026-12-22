import { describe, expect, it } from 'vitest';
import {
  availableSlots,
  cancelBooking,
  createBookingPage,
  createForm,
  createGathering,
  deleteBookingPage,
  findContactByEmail,
  getGathering,
  listBookings,
  listGuests,
  listInvoices,
  listPayments,
  listTasks,
  onlinePayView,
  preparePayLinks,
  publishBookingPages,
  publishFormStates,
  pullRelay,
  removeGuest,
  saveStripeAccount,
  sendBookingEmails,
  sendPayRequest,
  setOnlinePrice,
  signUpGuest,
  syncOnlinePayments,
  updateForm,
  createContact,
  type PriceTarget,
} from '@sam/core';
import { mailbox, pretendStripe } from '../../core/test/batch4Forms.stripe.js';
import { connected } from './batch4Forms.helpers.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const EMAIL = {
  key: 'email',
  label: 'Email',
  type: 'email',
  required: true,
  saveTo: 'email',
} as const;

async function setup() {
  const c = await connected();
  const stripe = pretendStripe(() => c.ctx.now());
  const post = mailbox();
  saveStripeAccount(c.ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  createForm(c.ctx, { id: 'class', name: 'Rose class', fields: [EMAIL] });
  const publish = async () => {
    await preparePayLinks(c.ctx, stripe.fetchImpl);
    await publishFormStates(c.ctx, c.fetchImpl);
    await publishBookingPages(c.ctx, c.fetchImpl);
  };
  const price = async (target: PriceTarget, amount: number | null) => {
    setOnlinePrice(c.ctx, target, amount);
    await publish();
  };
  const sync = () => syncOnlinePayments(c.ctx, post, stripe.fetchImpl);
  /** The link and reference on the page a visitor got. */
  const asked = (html: string) => {
    const m = /href="https:\/\/buy\.stripe\.com\/(\d+)\?client_reference_id=([\w-]+)"/.exec(html);
    return m === null ? null : { link: `plink_${m[1] ?? ''}`, ref: m[2] ?? '' };
  };
  const answer = async (email: string, extra: Record<string, string> = {}) =>
    asked((await c.send('/f/class', { email, ...extra })).text);
  const pull = () => pullRelay(c.ctx, c.fetchImpl);
  const tasks = () => listTasks(c.ctx).items.map((t) => t.title);
  return { ...c, stripe, post, publish, price, sync, asked, answer, pull, tasks };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const payments = (t: Setup, target: PriceTarget) => onlinePayView(t.ctx, target).payments;
const paidOf = (t: Setup, email: string) =>
  listInvoices(t.ctx, { contactId: findContactByEmail(t.ctx, email)?.id ?? '' });

describe('paying on a form', () => {
  it('asks after the answer is in, and counts the money once however often Stripe says it', async () => {
    const t = await setup();
    const target = { formId: 'class' };
    expect(await t.answer('free@m.example')).toBeNull();
    await t.price(target, 25);
    const pay = await t.answer('ann@m.example', { _pay: 'made-up-by-a-visitor-123' });
    expect(pay?.ref).not.toContain('made-up');
    await t.pull();
    expect(payments(t, target)).toMatchObject([
      { status: 'waiting', cents: 2500, what: 'Rose class' },
    ]);

    t.stripe.pay(pay?.link ?? '', 2500, 'GBP', pay?.ref);
    expect(await t.sync()).toEqual({ paid: 1, problems: [] });
    expect(await t.sync()).toEqual({ paid: 0, problems: [] });
    const [inv] = paidOf(t, 'ann@m.example');
    expect(inv).toMatchObject({ status: 'paid', totalCents: 2500, currency: 'GBP' });
    expect(listPayments(t.ctx, inv?.id ?? '')).toHaveLength(1);
    expect(payments(t, target)[0]).toMatchObject({ status: 'paid', invoiceId: inv?.id });
    expect(paidOf(t, 'free@m.example')).toEqual([]);

    // The same page paid a second time is told, not counted.
    t.stripe.pay(pay?.link ?? '', 2500, 'GBP', pay?.ref);
    await t.sync();
    await t.sync();
    expect(paidOf(t, 'ann@m.example')).toHaveLength(1);
    expect(t.tasks().filter((x) => x.startsWith('Paid twice'))).toHaveLength(1);
  });

  it('keeps money that comes before the answer, and says when nobody belongs to it', async () => {
    const t = await setup();
    await t.price({ formId: 'class' }, 25);
    const pay = await t.answer('ann@m.example');
    t.stripe.pay(pay?.link ?? '', 2500, 'GBP', pay?.ref);
    expect((await t.sync()).paid).toBe(0);
    await t.pull();
    expect((await t.sync()).paid).toBe(1);
    t.stripe.pay(pay?.link ?? '', 2500, 'GBP');
    await t.sync();
    expect(t.tasks()).toEqual([]);
    t.ctx.advance(DAY + MINUTE);
    await t.sync();
    await t.sync();
    expect(t.tasks()).toEqual(["Someone paid £25.00 online, but SAM can't tell who"]);
  });

  it('warns when less came in than was asked', async () => {
    const t = await setup();
    await t.price({ formId: 'class' }, 25);
    const pay = await t.answer('ann@m.example');
    await t.pull();
    t.stripe.pay(pay?.link ?? '', 100, 'GBP', pay?.ref);
    await t.sync();
    expect(paidOf(t, 'ann@m.example')[0]?.totalCents).toBe(100);
    expect(t.tasks()).toEqual(['Paid £1.00 instead of £25.00: Rose class']);
  });

  it('a new price gets a new page, and the old page still counts until it is closed', async () => {
    const t = await setup();
    const target = { formId: 'class' };
    await t.price(target, 25);
    const before = await t.answer('ann@m.example');
    await t.price(target, 30);
    expect(t.stripe.links.get(before?.link ?? '')?.active).toBe(false);
    const now = await t.answer('bo@m.example');
    expect(now?.link).not.toBe(before?.link);
    await t.pull();
    t.stripe.pay(before?.link ?? '', 2500, 'GBP', before?.ref);
    await t.sync();
    expect(paidOf(t, 'ann@m.example')[0]?.totalCents).toBe(2500);
    // Nothing to pay any more: nobody is asked.
    await t.price(target, null);
    expect(await t.answer('cy@m.example')).toBeNull();
    expect(onlinePayView(t.ctx, target)).toMatchObject({ price: null, open: false });
  });

  it('emails the pay page once to someone who did not pay, or when a person asks for it', async () => {
    const t = await setup();
    await t.price({ formId: 'class' }, 25);
    const pay = await t.answer('ann@m.example');
    await t.pull();
    await t.sync();
    expect(t.post.sent).toHaveLength(0);
    t.ctx.advance(11 * MINUTE);
    await t.sync();
    await t.sync();
    expect(t.post.sent).toHaveLength(1);
    expect(t.post.sent[0]?.text).toContain(`client_reference_id=${pay?.ref ?? ''}`);
    const [p] = payments(t, { formId: 'class' });
    await sendPayRequest(t.ctx, t.post, p?.id ?? '');
    expect(t.post.sent).toHaveLength(2);
    t.stripe.pay(pay?.link ?? '', 2500, 'GBP', pay?.ref);
    await t.sync();
    await expect(sendPayRequest(t.ctx, t.post, p?.id ?? '')).rejects.toThrow(/not waiting/);
    await expect(sendPayRequest(t.ctx, t.post, 'x')).rejects.toThrow(/not found/i);
  });

  it('refuses what could not work', async () => {
    const t = await setup();
    expect(() => setOnlinePrice(t.ctx, { formId: 'nope' }, 5)).toThrow(/not found/i);
    expect(() => setOnlinePrice(t.ctx, { formId: 'class' }, 0)).toThrow(/more than 0/);
    expect(() => setOnlinePrice(t.ctx, {}, 5)).toThrow();
    setOnlinePrice(t.ctx, { formId: 'class' }, 5);
    const popup = { title: 'Hi', when: 'seconds', amount: 5, againAfterDays: 7 } as const;
    expect(() => updateForm(t.ctx, 'class', { popup })).toThrow(/pop-up/);
    setOnlinePrice(t.ctx, { formId: 'class' }, null);
    updateForm(t.ctx, 'class', { popup });
    expect(() => setOnlinePrice(t.ctx, { formId: 'class' }, 5)).toThrow(/pop-up/);
    // A relay only takes a real web address to send people to.
    for (const url of ['javascript:alert(1)', 'http://buy.example/x', 'https://x.example/?a=1']) {
      const form = {
        id: 'class',
        left: null,
        closesAt: null,
        message: 'Closed',
        pay: { url, label: '£5' },
      };
      expect((await t.put('/forms', { forms: [form] })).status).toBe(400);
    }
  });
});

describe('paying for an event', () => {
  async function event(places: number | null) {
    const t = await setup();
    const g = createGathering(t.ctx, {
      name: 'Open day',
      startsAt: new Date(t.ctx.now().getTime() + 9 * DAY).toISOString(),
      places,
      formId: 'class',
    });
    await t.price({ formId: 'class' }, 99);
    await t.price({ gatheringId: g.id }, 12.5);
    return { t, g, target: { gatheringId: g.id } };
  }

  it('its price goes before the one of its form, and the guest list shows who paid', async () => {
    const { t, g, target } = await event(null);
    const pay = await t.answer('ann@m.example');
    // Signing up again shows a new page: that one counts.
    const again = await t.answer('ann@m.example');
    await t.pull();
    expect(payments(t, target)).toHaveLength(1);
    expect(payments(t, { formId: 'class' })).toEqual([]);
    t.stripe.pay(again?.link ?? '', 1250, 'GBP', again?.ref);
    await t.sync();
    expect(pay?.link).toBe(again?.link);
    expect(payments(t, target)).toMatchObject([{ status: 'paid', cents: 1250, what: 'Open day' }]);
    expect(listGuests(t.ctx, g.id)).toMatchObject([{ status: 'coming' }]);
    removeGuest(t.ctx, g.id, findContactByEmail(t.ctx, 'ann@m.example')?.id ?? '');
    expect(t.tasks()).toEqual(['Cancelled after paying £12.50: Open day']);
  });

  it('nobody pays for the waiting list, until a place comes free', async () => {
    const { t, g, target } = await event(1);
    await t.answer('ann@m.example');
    await t.pull();
    await t.publish();
    expect(await t.answer('bo@m.example')).toBeNull();
    await t.pull();
    expect(getGathering(t.ctx, g.id).counts).toMatchObject({ coming: 1, waiting: 1 });
    expect(payments(t, target)).toHaveLength(1);
    removeGuest(t.ctx, g.id, findContactByEmail(t.ctx, 'ann@m.example')?.id ?? '');
    await t.sync();
    expect(t.post.sent.map((m) => m.to)).toEqual(['bo@m.example']);
    expect(
      payments(t, target)
        .map((p) => p.status)
        .sort(),
    ).toEqual(['dropped', 'waiting']);
  });

  it('never emails someone the team added, unless a person asks', async () => {
    const { t, g, target } = await event(null);
    signUpGuest(t.ctx, g.id, createContact(t.ctx, { email: 'cy@m.example' }).id);
    t.ctx.advance(DAY);
    await t.sync();
    expect(t.post.sent).toHaveLength(0);
    expect(payments(t, target)).toMatchObject([{ status: 'waiting' }]);
  });
});

describe('a deposit for a booking', () => {
  async function booked() {
    const t = await setup();
    const page = createBookingPage(t.ctx, { title: 'Haircut', durationMinutes: 60 });
    await t.price({ pageId: page.id }, 10);
    expect((await t.get('/book/haircut')).text).toContain('£10.00 to pay when you book');
    const start = availableSlots(t.ctx, page.id)[5]?.start ?? '';
    const res = await t.send('/book/haircut', { start, name: 'Ann Lee', email: 'ann@m.example' });
    expect(res.text).toContain('Pay to keep your time');
    await t.pull();
    const isFree = () => availableSlots(t.ctx, page.id).some((s) => s.start === start);
    return { t, page, pay: t.asked(res.text), isFree, target: { pageId: page.id } };
  }

  it('confirms only after the deposit is paid', async () => {
    const { t, pay, isFree } = await booked();
    expect(isFree()).toBe(false);
    await sendBookingEmails(t.ctx, t.post);
    expect(t.post.sent).toHaveLength(0);
    t.stripe.pay(pay?.link ?? '', 1000, 'GBP', pay?.ref);
    await t.sync();
    await sendBookingEmails(t.ctx, t.post);
    expect(t.post.sent.map((m) => m.subject)).toEqual(['Confirmed: Haircut with Bloom']);
    expect(paidOf(t, 'ann@m.example')).toMatchObject([{ status: 'paid', totalCents: 1000 }]);
    t.ctx.advance(2 * 60 * MINUTE);
    await t.sync();
    expect(isFree()).toBe(false);
    cancelBooking(t.ctx, listBookings(t.ctx)[0]?.id ?? '');
    expect(t.tasks()).toEqual(['Cancelled after paying £10.00: Deposit for Haircut']);
  });

  it('gives an unpaid time back after an hour, but only when Stripe was asked', async () => {
    const { t, pay, isFree, target } = await booked();
    t.ctx.advance(61 * MINUTE);
    const offline = (() => Promise.reject(new Error('offline'))) as typeof fetch;
    expect((await syncOnlinePayments(t.ctx, null, offline)).problems).toHaveLength(1);
    expect(isFree()).toBe(false);
    await t.sync();
    expect(isFree()).toBe(true);
    expect(payments(t, target)[0]?.status).toBe('released');

    // Paid on a page that was still open: the money is kept safe and a person helps.
    t.stripe.pay(pay?.link ?? '', 1000, 'GBP', pay?.ref);
    await t.sync();
    expect(paidOf(t, 'ann@m.example')).toMatchObject([{ status: 'paid' }]);
    expect(t.tasks()).toEqual(['£10.00 came in too late: Deposit for Haircut']);
  });

  it('confirms the ones that wait when the deposit is switched off, or after a long silence', async () => {
    const a = await booked();
    await a.t.price(a.target, null);
    await sendBookingEmails(a.t.ctx, a.t.post);
    expect(a.t.post.sent).toHaveLength(1);
    const b = await booked();
    b.t.ctx.advance(3 * 60 * MINUTE + MINUTE);
    await sendBookingEmails(b.t.ctx, b.t.post);
    expect(b.t.post.sent).toHaveLength(1);
    deleteBookingPage(b.t.ctx, b.page.id);
    await b.t.publish();
    expect([...b.t.stripe.links.values()].map((l) => l.active)).toEqual([false]);
  });
});
