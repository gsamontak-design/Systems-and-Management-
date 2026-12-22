import { describe, expect, it } from 'vitest';
import { sendBlocker } from '../src/channels/consent.js';
import { createContact, listContacts, updateContact } from '../src/crm/contacts.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { eventsAfter } from '../src/events/events.js';
import { createInvoice, listInvoices } from '../src/revenue/invoices.js';
import { invoiceFromQuote } from '../src/revenue/invoices.js';
import { createQuote, decideQuote, listQuotes } from '../src/revenue/quotes.js';
import { createTicket, listTickets } from '../src/service/tickets.js';
import { addSampleData, removeSampleData, sampleStatus } from '../src/start/sampleData.js';
import { makeCtx } from './helpers.js';

const TABLES =
  `contacts companies deals tasks notes tickets ticket_messages quotes invoices line_items
  payments products events deal_stage_history`.split(/\s+/);

describe('sample data', () => {
  it('fills SAM, clearly marked, and can only be added once', () => {
    const ctx = makeCtx();
    expect(sampleStatus(ctx)).toEqual({ records: 0, canAdd: true });
    expect(addSampleData(ctx).records).toBeGreaterThan(20);
    for (const c of listContacts(ctx, { limit: 50 }).items) {
      expect(c.lastName).toContain('(sample)');
      expect(c.email).toMatch(/@sample\.invalid$/);
      expect(sendBlocker(ctx, c.id, 'email', 'transactional')).toContain('sample contact');
    }
    expect(listInvoices(ctx, { overdue: true })).toHaveLength(1);
    expect(eventsAfter(ctx, null)).toEqual([]);
    expect(() => addSampleData(ctx)).toThrow('already there');
  });

  it('goes away completely, and leaves real records and numbers alone', () => {
    const ctx = makeCtx();
    const mine = createContact(ctx, { email: 'ann@lee.example' });
    addSampleData(ctx);
    const samples = listContacts(ctx, { limit: 50 }).items.filter((c) => c.id !== mine.id);
    const kept = samples[0]?.id ?? '';
    updateContact(ctx, kept, { email: 'real@person.example' });
    expect(sendBlocker(ctx, kept, 'email', 'transactional')).toBeNull();
    const deal = createDeal(ctx, { name: 'Mine', contactId: samples[1]?.id });
    // Made from a sample quote, so it goes too.
    const quote = listQuotes(ctx)[0]?.id ?? '';
    ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(quote);
    decideQuote(ctx, quote, { decision: 'accepted', by: 'Elena' });
    invoiceFromQuote(ctx, quote);
    const lines = [{ name: 'Work', unitPrice: 10, quantity: 1 }];
    const invoice = createInvoice(ctx, { contactId: mine.id, lines });
    expect(createQuote(ctx, { title: 'Mine', lines }).number).toBe(1001);
    expect(createTicket(ctx, { subject: 'Mine' }).number).toBe(1001);

    expect(removeSampleData(ctx).records).toBe(0);
    expect(
      listContacts(ctx, { limit: 50 })
        .items.map((c) => c.id)
        .sort(),
    ).toEqual([mine.id, kept].sort());
    expect(getDeal(ctx, deal.id).contactId).toBeNull();
    expect(listInvoices(ctx).map((i) => i.id)).toEqual([invoice.id]);
    expect(listTickets(ctx).items.map((t) => t.subject)).toEqual(['Mine']);
  });

  it('leaves nothing at all behind in an empty SAM', () => {
    const ctx = makeCtx();
    const count = () =>
      TABLES.map((t) => [t, ctx.db.prepare(`SELECT count(*) FROM ${t}`).pluck().get()]);
    const before = count();
    addSampleData(ctx);
    removeSampleData(ctx);
    expect(count()).toEqual(before);
    expect(addSampleData(ctx).records).toBeGreaterThan(20);
  });

  it('is only for an empty SAM', () => {
    const ctx = makeCtx();
    for (let i = 0; i < 20; i += 1) createContact(ctx, { firstName: `P${String(i)}` });
    expect(sampleStatus(ctx).canAdd).toBe(false);
    expect(() => addSampleData(ctx)).toThrow('for an empty SAM');
  });
});
