import { describe, expect, it } from 'vitest';
import {
  createContact,
  askForCard,
  createRecurringInvoice,
  listContacts,
  noteRelayCan,
  saveSettings,
  saveStripeAccount,
} from '@sam/core';
import { mailbox, pretendStripe } from '../../core/test/batch4Forms.stripe.js';
import { owner, teammate } from './kit.js';

describe('app API: automatic card payments', () => {
  it('shows, asks for and stops them, for people whose role allows it', async () => {
    const { ok, call, ctx, base } = await owner();
    const stripe = pretendStripe(() => ctx.now());
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      publicBaseUrl: base,
    });
    const person = listContacts(ctx).items.find((c) => c.email !== null);
    const sub = createRecurringInvoice(ctx, {
      contactId: person?.id ?? '',
      unit: 'month',
      autoSend: true,
      lines: [{ name: 'Flowers', quantity: 1, unitPrice: 40 }],
    });
    const at = { recurringId: sub.id };
    expect(await ok('cardPayments', at)).toEqual({ ready: false, agreements: [], charges: [] });
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    noteRelayCan(ctx, { can: ['cards'] });
    expect(await ok('cardPayments', at)).toMatchObject({ ready: true });
    // No mailbox is connected here, and nobody is asked without one.
    expect((await call('askForCard', { ask: { ...at, maxAmount: 40 } })).status).not.toBe(200);
    await askForCard(ctx, mailbox(), { ...at, maxAmount: 40 }, stripe.fetchImpl);
    const { agreements } = await ok<{ agreements: { id: string }[] }>('cardPayments', at);
    expect((await call('retryCardCharge', { invoiceId: 'x' })).status).toBe(404);

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('cardPayments', at)).toBe(200);
    for (const op of ['askForCard', 'stopCardPayments', 'retryCardCharge']) {
      expect(await viewer(op, { id: agreements[0]?.id })).toBe(403);
    }
    expect(await ok('stopCardPayments', { id: agreements[0]?.id })).toMatchObject({
      status: 'stopped',
      stoppedBy: 'team',
    });
  });
});

describe('app API: your own surveys', () => {
  it('makes, shows and deletes them, for people whose role allows it', async () => {
    const { ok, call, ctx, base } = await owner();
    const survey = {
      name: 'After the class',
      questions: [{ type: 'stars', label: 'How was it?' }],
    };
    const saved = await ok<{ id: string }>('saveOwnSurvey', { survey });
    expect(await ok('ownSurveys')).toMatchObject([{ id: saved.id, answers: 0 }]);
    expect(await ok('ownSurvey', { id: saved.id })).toMatchObject({ people: 0, link: null });
    const contactId = listContacts(ctx).items[0]?.id;
    // Without a relay that has the page, nothing is sent.
    expect((await call('sendOwnSurvey', { id: saved.id, contactId })).status).not.toBe(200);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('ownSurvey', { id: saved.id })).toBe(200);
    for (const op of ['saveOwnSurvey', 'deleteOwnSurvey', 'sendOwnSurvey']) {
      expect(await viewer(op, { id: saved.id, contactId, survey })).toBe(403);
    }
    await ok('deleteOwnSurvey', { id: saved.id });
    expect(await ok('ownSurveys')).toEqual([]);
  });
});

describe('app API: being found online', () => {
  it('checks the website and keeps what AI services said, for people who may change things', async () => {
    const page = '<title>Bloom</title><h1>Bloom</h1>';
    const { ok, call, ctx, base } = await owner({
      fetch: () =>
        Promise.resolve(new Response(page, { headers: { 'content-type': 'text/html' } })),
    });
    // 203.0.113.x is set aside for examples, so nothing has to be looked up.
    const address = '203.0.113.5';
    expect((await call('checkSite', { address, own: false })).status).toBe(400);
    expect(await ok('checkSite', { address, own: true })).toMatchObject({ pages: 1 });
    expect(await ok('siteChecks')).toMatchObject({ last: { pages: 1 }, history: [{ pages: 1 }] });
    const { id } = await ok<{ id: string }>('addAiSearchQuestion', { question: 'Best florist?' });
    const answer = { questionId: id, service: 'ChatGPT', askedOn: '2026-01-05', named: true };
    const kept = await ok<{ id: string }>('recordAiSearchAnswer', { answer });
    expect(await ok('aiSearch')).toMatchObject({ months: [{ asked: 1, named: 1 }] });
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('siteChecks', {})).toBe(200);
    expect(await viewer('checkSite', { address, own: true })).toBe(403);
    expect(await viewer('addAiSearchQuestion', { question: 'Q' })).toBe(403);
    await ok('removeAiSearchAnswer', { id: kept.id });
    await ok('removeAiSearchQuestion', { id });
    expect(await ok('aiSearch')).toMatchObject({ questions: [] });
  });
});

describe('app API: a page from a sentence', () => {
  it('is only for people who may make pages, and needs the AI', async () => {
    const { call, ctx, base } = await owner();
    const ask = { wish: 'A page for weddings' };
    expect((await call('pageFromWords', { ask })).status).not.toBe(200);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('pageFromWords', { ask })).toBe(403);
  });
});

describe('app API: rooms and equipment', () => {
  it('sets what a booking page uses, for people who may change bookings', async () => {
    const { ok, call, ctx, base } = await owner();
    const page = await ok<{ id: string }>('createBookingPage', {
      page: { title: 'Massage', durationMinutes: 60 },
    });
    const room = await ok<{ id: string }>('saveBookingResource', {
      resource: { name: 'Room', quantity: 1 },
    });
    const uses = [{ resourceId: room.id, amount: 1, per: 'time' }];
    await ok('setPageResources', { pageId: page.id, uses });
    expect(await ok('bookingResources', { pageId: page.id })).toMatchObject({ uses });
    expect(await ok('bookingResources')).toMatchObject({ resources: [{ name: 'Room' }], uses: [] });
    expect((await call('deleteBookingResource', { id: room.id })).status).toBe(409);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('bookingResources', {})).toBe(200);
    for (const op of ['saveBookingResource', 'setPageResources', 'deleteBookingResource']) {
      expect(await viewer(op, { id: room.id, pageId: page.id, uses })).toBe(403);
    }
    await ok('setPageResources', { pageId: page.id, uses: [] });
    await ok('deleteBookingResource', { id: room.id });
  });
});

describe('app API: e-invoices', () => {
  it('makes the file from saved details, which only people who may change invoices can set', async () => {
    const { ok, ctx, base, call } = await owner();
    const contact = createContact(ctx, { email: 'ann@acme.example', firstName: 'Ann' });
    const inv = await ok<{ id: string }>('createInvoice', {
      invoice: {
        contactId: contact.id,
        lines: [{ name: 'Work', quantity: 1, unitPrice: 100, taxPercent: 20 }],
      },
    });
    await ok('issueInvoice', { id: inv.id });
    const details = { name: 'A', street: 'S 1', city: 'C', postcode: '1', country: 'ie' };
    expect((await call('eInvoice', { id: inv.id, ask: {} })).status).toBe(409);
    await ok('saveEInvoiceSeller', { details: { ...details, vatId: 'IE 1234567A' } });
    await ok('saveEInvoiceBuyer', { id: inv.id, details });
    expect(await ok('eInvoiceView', { id: inv.id })).toMatchObject({
      seller: { vatId: 'IE1234567A' },
      buyer: { country: 'IE' },
    });
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('eInvoice', { id: inv.id, ask: {} })).toBe(200);
    for (const op of ['saveEInvoiceSeller', 'saveEInvoiceBuyer']) {
      expect(await viewer(op, { id: inv.id, details })).toBe(403);
    }
  });
});
