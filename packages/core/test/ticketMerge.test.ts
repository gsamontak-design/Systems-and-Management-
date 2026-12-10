import { describe, expect, it } from 'vitest';
import type { EmailTransport } from '../src/channels/email.js';
import { createContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { getLeadRotation, nextLeadOwner, saveLeadRotation } from '../src/crm/owners.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import { sendSurvey } from '../src/service/surveys.js';
import { ticketFromChat } from '../src/service/ticketChannels.js';
import {
  addCustomerMessage,
  createTicket,
  getTicket,
  getTicketRules,
  mergeTickets,
  replyToTicket,
  saveTicketRules,
  ticketMessages,
  updateTicket,
} from '../src/service/tickets.js';
import { receiveChatMessage } from '../src/channels/chat.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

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
const HOUR = 3_600_000;

describe('merging tickets', () => {
  it('moves messages, notes, tags and survey links to the primary and closes the duplicate', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      publicBaseUrl: 'https://relay.example/s/site',
    });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const primary = createTicket(ctx, {
      subject: 'Order late',
      body: 'Where is my order?',
      contactId: ann.id,
      tags: ['delivery'],
    });
    ctx.advance(HOUR);
    const dup = createTicket(ctx, {
      subject: 'Still waiting',
      body: 'Any news on the order?',
      contactId: ann.id,
      tags: ['delivery', 'angry'],
    });
    ctx.advance(HOUR);
    replyToTicket(ctx, primary.id, { body: 'Looking into it', author: 'Kim' });
    ctx.advance(HOUR);
    replyToTicket(ctx, dup.id, { body: 'Called the courier', internal: true });
    const box: EmailTransport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };
    const survey = await sendSurvey(ctx, box, {
      contactId: ann.id,
      survey: 'csat',
      ticketId: dup.id,
    });

    const after = mergeTickets(ctx, primary.id, dup.id, { author: 'Sam' });
    expect(after.tags).toEqual(['delivery', 'angry']);
    expect(after.mergedInto).toBeNull();
    // Everything in time order, ending with the merge note.
    expect(ticketMessages(ctx, primary.id).map((m) => m.body)).toEqual([
      'Where is my order?',
      'Any news on the order?',
      'Looking into it',
      'Called the courier',
      `Ticket #${String(dup.number)} was merged into this one.`,
    ]);
    const closed = getTicket(ctx, dup.id);
    expect(closed).toMatchObject({ status: 'closed', mergedInto: primary.id });
    expect(ticketMessages(ctx, dup.id)).toMatchObject([
      { kind: 'note', author: 'Sam', body: `Merged into ticket #${String(primary.number)}.` },
    ]);
    const sent = ctx.db.prepare('SELECT ticket_id FROM messages WHERE id = ?').get(survey.id) as {
      ticket_id: string;
    };
    expect(sent.ticket_id).toBe(primary.id);
    expect(types(ctx, ann.id)).toContain('ticket.merged');

    // The customer writing again on the old ticket lands on the primary.
    addCustomerMessage(ctx, dup.id, { body: 'Hello?' });
    expect(ticketMessages(ctx, primary.id).at(-1)?.body).toBe('Hello?');
    expect(getTicket(ctx, dup.id).status).toBe('closed');
  });

  it('refuses self-merges, closed or merged tickets, and other customers unless forced', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const a = createTicket(ctx, { subject: 'A', contactId: ann.id });
    const b = createTicket(ctx, { subject: 'B', contactId: ann.id });
    const c = createTicket(ctx, { subject: 'C', contactId: bo.id });
    const shut = createTicket(ctx, { subject: 'Done', contactId: ann.id });
    updateTicket(ctx, shut.id, { status: 'closed' });

    expect(err(() => mergeTickets(ctx, a.id, a.id)).code).toBe('VALIDATION');
    expect(err(() => mergeTickets(ctx, shut.id, b.id)).code).toBe('CONFLICT');
    expect(err(() => mergeTickets(ctx, 'nope', b.id)).code).toBe('NOT_FOUND');
    const other = err(() => mergeTickets(ctx, a.id, c.id));
    expect(other.code).toBe('CONFLICT');
    expect(other.message).toContain('different customers');
    // Nothing moved after a refusal.
    expect(getTicket(ctx, c.id).status).toBe('new');

    expect(mergeTickets(ctx, a.id, c.id, { force: true }).id).toBe(a.id);
    expect(err(() => mergeTickets(ctx, a.id, c.id)).message).toContain('already merged');
    mergeTickets(ctx, a.id, b.id);
    // A merged ticket can not take others in.
    expect(err(() => mergeTickets(ctx, b.id, shut.id, { force: true })).code).toBe('CONFLICT');
    // A closed duplicate merges without being closed twice.
    expect(mergeTickets(ctx, a.id, shut.id).tags).toEqual([]);
    expect(getTicket(ctx, shut.id).mergedInto).toBe(a.id);
  });
});

function team() {
  const ctx = makeCtx();
  const PW = 'correct horse battery';
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const add = (name: string) =>
    createUser(asSam, {
      email: `${name.toLowerCase()}@bloom.example`,
      name,
      role: 'staff',
      password: PW,
    });
  return { ctx, asSam, sam, kim: add('Kim'), lee: add('Lee') };
}

describe('ticket assignment rules', () => {
  it('leaves tickets unassigned when there are no rules', () => {
    const { ctx } = team();
    expect(getTicketRules(ctx)).toEqual([]);
    expect(createTicket(ctx, { subject: 'Refund please' }).assignee).toBeNull();
  });

  it('gives a new ticket to the first matching rule, taking turns', () => {
    const { ctx, asSam, sam, kim, lee } = team();
    saveTicketRules(ctx, [
      { name: 'Money', words: ['Refund', 'invoice'], userIds: [kim.id, lee.id, kim.id] },
      { name: 'Urgent chats', channels: ['chat'], priorities: ['urgent'], userIds: [sam.id] },
      { userIds: [sam.id] },
    ]);
    expect(getTicketRules(ctx)[0]).toEqual({
      name: 'Money',
      words: ['Refund', 'invoice'],
      userIds: [kim.id, lee.id],
    });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const t1 = createTicket(ctx, {
      subject: 'Question',
      body: 'I want a REFUND',
      contactId: ann.id,
    });
    const t2 = createTicket(ctx, { subject: 'Invoice wrong', channel: 'email' });
    const t3 = createTicket(ctx, { subject: 'Refund again' });
    expect([t1.assignee, t2.assignee, t3.assignee]).toEqual(['Kim', 'Lee', 'Kim']);
    expect(createTicket(ctx, { subject: 'Hi', channel: 'chat', priority: 'urgent' }).assignee).toBe(
      'Sam',
    );
    // An assignee given by hand wins over the rules.
    expect(createTicket(ctx, { subject: 'Refund', assignee: 'Bo' }).assignee).toBe('Bo');
    const assigned = contactTimeline(ctx, ann.id).items.find((e) => e.type === 'ticket.assigned');
    expect(assigned?.properties).toMatchObject({ assignee: 'Kim', rule: 'Money' });

    // Someone turned off is skipped; a rule with nobody active falls through to the next.
    setUserDisabled(asSam, lee.id, true);
    expect(createTicket(ctx, { subject: 'refund' }).assignee).toBe('Kim');
    expect(createTicket(ctx, { subject: 'refund' }).assignee).toBe('Kim');
    setUserDisabled(asSam, kim.id, true);
    expect(createTicket(ctx, { subject: 'refund' }).assignee).toBe('Sam');
  });

  it('routes tickets from every channel, e.g. a website chat', () => {
    const { ctx, kim } = team();
    saveTicketRules(ctx, [{ channels: ['chat'], userIds: [kim.id] }]);
    const chat = receiveChatMessage(ctx, { chat: 'c1', text: 'Do you deliver?', key: 'k1' });
    expect(ticketFromChat(ctx, chat.chatId).assignee).toBe('Kim');
    expect(createTicket(ctx, { subject: 'By phone', channel: 'phone' }).assignee).toBeNull();
  });

  it('records assigning by hand too', () => {
    const { ctx } = team();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    updateTicket(ctx, t.id, { assignee: 'Kim' });
    updateTicket(ctx, t.id, { assignee: null });
    expect(types(ctx, ann.id).filter((x) => x === 'ticket.assigned')).toHaveLength(1);
  });

  it('checks the rules', () => {
    const { ctx, kim } = team();
    expect(err(() => saveTicketRules(ctx, [{ userIds: [] }])).code).toBe('VALIDATION');
    expect(err(() => saveTicketRules(ctx, [{ userIds: ['nobody'] }])).code).toBe('VALIDATION');
    expect(err(() => saveTicketRules(ctx, [{ userIds: [kim.id], channels: ['fax'] }])).code).toBe(
      'VALIDATION',
    );
    expect(err(() => saveTicketRules(ctx, 'nope')).code).toBe('VALIDATION');
    expect(saveTicketRules(ctx, [])).toEqual([]);
  });

  it('keeps lead sharing working the same (shared turn-taking)', () => {
    const { ctx, kim, lee } = team();
    saveLeadRotation(ctx, { userIds: [kim.id, lee.id] });
    expect([nextLeadOwner(ctx), nextLeadOwner(ctx), nextLeadOwner(ctx)]).toEqual([
      kim.id,
      lee.id,
      kim.id,
    ]);
    expect(getLeadRotation(ctx).next).toBe(1);
  });
});
