import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { portalView } from '../src/service/portal.js';
import {
  createRecurringTicket,
  createTicketTemplate,
  openRecurringTickets,
  ticketFromTemplate,
} from '../src/service/ticketTemplates.js';
import { createTicket, ticketMessages } from '../src/service/tickets.js';
import { makeCtx } from './helpers.js';

describe('who wrote the first message of a ticket', () => {
  it('is the team for a repeating ticket, and the customer for one they opened', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const t = createTicketTemplate(ctx, { name: 'Visit', subject: 'Boiler', body: 'Yearly visit' });
    createRecurringTicket(ctx, {
      templateId: t.id,
      contactId: ann.id,
      every: 'year',
      nextOn: '2026-12-03',
    });
    const [repeat] = openRecurringTickets(ctx);
    const own = createTicket(ctx, { subject: 'Leak', body: 'Help!', contactId: ann.id });
    const kinds = (id = '') => ticketMessages(ctx, id).map((m) => [m.kind, m.author, m.body]);
    expect(kinds(repeat?.id)).toEqual([['reply', null, 'Yearly visit']]);
    expect(kinds(own.id)).toEqual([['customer', null, 'Help!']]);
    expect(kinds(ticketFromTemplate(ctx, t.id).id)[0]?.[0]).toBe('customer');
    // It is not an answer: the first reply is still due.
    expect(repeat?.firstRespondedAt).toBeNull();
    const seen = portalView(ctx, ann.id).tickets.map((x) => x.messages[0]?.from);
    expect(seen.sort()).toEqual(['team', 'you']);
  });
});
