import { describe, expect, it } from 'vitest';
import type { EmailTransport } from '../src/channels/email.js';
import { createContact } from '../src/crm/contacts.js';
import { contactTimeline } from '../src/events/events.js';
import { linkedTickets, linkTicket, solveLinkedTickets } from '../src/service/ticketLinks.js';
import {
  createTicket,
  getTicket,
  mergeTickets,
  ticketMessages,
  updateTicket,
} from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx, type TestCtx } from './helpers.js';

const open = (ctx: TestCtx, subject: string, contactId?: string) =>
  createTicket(ctx, { subject, ...(contactId === undefined ? {} : { contactId }) });

describe('linked tickets', () => {
  it('link one level deep, and unlink', () => {
    const ctx = makeCtx();
    const main = open(ctx, 'Outage');
    const a = open(ctx, 'No internet');
    const b = open(ctx, 'Site down');
    expect(linkTicket(ctx, b.id, main.id).problemId).toBe(main.id);
    linkTicket(ctx, a.id, main.id);
    expect(linkedTickets(ctx, main.id).map((t) => t.id)).toEqual([a.id, b.id]);
    const c = open(ctx, 'Other');
    expect(() => linkTicket(ctx, c.id, c.id)).toThrow(/itself/);
    expect(() => linkTicket(ctx, c.id, a.id)).toThrow(/link to that one/);
    expect(() => linkTicket(ctx, main.id, c.id)).toThrow(/has tickets linked/);
    expect(linkTicket(ctx, a.id, null).problemId).toBeNull();
    mergeTickets(ctx, c.id, a.id);
    expect(() => linkTicket(ctx, a.id, main.id)).toThrow(/merged/);
    expect(() => linkTicket(ctx, main.id, a.id)).toThrow(/merged/);
  });

  it('solving the main one answers each customer once and solves the reports', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'B',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Market St',
    });
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const bo = createContact(ctx, { email: 'bo@x.example' });
    const main = open(ctx, 'Outage');
    const reports = [
      open(ctx, 'A1', ann.id),
      open(ctx, 'A2', ann.id),
      open(ctx, 'B', bo.id),
      open(ctx, 'Nobody'),
      open(ctx, 'Old', bo.id),
    ];
    for (const r of reports) linkTicket(ctx, r.id, main.id);
    updateTicket(ctx, reports[4]?.id ?? '', { status: 'solved' });
    const sent: string[] = [];
    const email: EmailTransport = {
      send: (m) => {
        if (m.to === 'bo@x.example') return Promise.reject(new Error('mailbox full'));
        sent.push(m.to);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    const input = { body: 'Fixed now.', author: 'Pat' };
    await expect(solveLinkedTickets(ctx, main.id, input, { email })).rejects.toThrow(/main ticket/);
    updateTicket(ctx, main.id, { status: 'solved' });
    await expect(solveLinkedTickets(ctx, main.id, { body: ' ' }, { email })).rejects.toThrow(
      /reply/,
    );
    // A second click while the first is still sending answers nobody twice.
    const first = solveLinkedTickets(ctx, main.id, input, { email });
    await expect(solveLinkedTickets(ctx, main.id, input, { email })).rejects.toThrow(/right now/);
    expect(await first).toEqual({
      solved: 4,
      problems: [
        { number: reports[2]?.number, message: expect.stringContaining('mailbox full') as string },
      ],
    });
    expect(sent).toEqual(['ann@x.example']);
    for (const r of reports.slice(0, 4)) {
      expect(getTicket(ctx, r.id)).toMatchObject({ status: 'solved' });
      expect(getTicket(ctx, r.id).firstRespondedAt).not.toBeNull();
      expect(ticketMessages(ctx, r.id).map((m) => m.body)).toEqual(['Fixed now.']);
    }
    expect(ticketMessages(ctx, reports[4]?.id ?? '')).toEqual([]);
    const types = contactTimeline(ctx, ann.id).items.map((e) => e.type);
    expect(types.filter((t) => t === 'ticket.solved')).toHaveLength(2);
    expect(await solveLinkedTickets(ctx, main.id, input)).toEqual({ solved: 0, problems: [] });
  });

  it('merging keeps links right', () => {
    const ctx = makeCtx();
    const problem = (id: string) => getTicket(ctx, id).problemId;
    // A main ticket merged into a plain one: its reports follow.
    const main = open(ctx, 'Main');
    const r1 = open(ctx, 'R1');
    const r2 = open(ctx, 'R2');
    linkTicket(ctx, r1.id, main.id);
    linkTicket(ctx, r2.id, main.id);
    const keep = open(ctx, 'Keep');
    mergeTickets(ctx, keep.id, main.id);
    expect([problem(r1.id), problem(r2.id)]).toEqual([keep.id, keep.id]);
    // A main ticket merged into its own report: the report becomes the main one.
    mergeTickets(ctx, r1.id, keep.id);
    expect([problem(r1.id), problem(r2.id)]).toEqual([null, r1.id]);
    // A report merged into its main ticket is no longer linked.
    mergeTickets(ctx, r1.id, r2.id);
    expect([problem(r1.id), problem(r2.id)]).toEqual([null, null]);
    // A report merged into a plain ticket passes its link on.
    const other = open(ctx, 'Other');
    linkTicket(ctx, other.id, r1.id);
    const plain = open(ctx, 'Plain');
    mergeTickets(ctx, plain.id, other.id);
    expect([problem(plain.id), problem(other.id)]).toEqual([r1.id, null]);
    // A main ticket merged into a report of another one: no chains.
    const main2 = open(ctx, 'Main 2');
    const r3 = open(ctx, 'R3');
    linkTicket(ctx, r3.id, main2.id);
    mergeTickets(ctx, plain.id, main2.id);
    expect([problem(plain.id), problem(r3.id)]).toEqual([r1.id, r1.id]);
    // A report merged into another main ticket: that one stays a main ticket.
    const main3 = open(ctx, 'Main 3');
    linkTicket(ctx, open(ctx, 'R4').id, main3.id);
    mergeTickets(ctx, main3.id, r3.id);
    expect(problem(main3.id)).toBeNull();
  });
});
