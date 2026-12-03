import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact, findContactByEmail } from '../src/crm/contacts.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import {
  addCustomerMessage,
  checkServiceTargets,
  createTicket,
  DEFAULT_SERVICE_POLICY,
  findTicketByNumber,
  getServicePolicy,
  getTicket,
  listTickets,
  replyToTicket,
  saveServicePolicy,
  ticketMessages,
  updateTicket,
} from '../src/service/tickets.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;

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

describe('tickets', () => {
  it('opens tickets with numbers, targets and the customer’s company', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@acme.io', companyId: acme.id });
    const t = createTicket(ctx, {
      subject: ' Order never arrived ',
      body: 'Where is order 42?',
      contactId: ann.id,
      priority: 'high',
      channel: 'email',
      tags: ['delivery'],
    });
    expect(t).toMatchObject({
      number: 1001,
      subject: 'Order never arrived',
      status: 'new',
      companyId: acme.id,
      // High: first reply within 4 hours, solved within 24 (no business hours set).
      firstResponseDueAt: '2026-12-03T04:00:00.000Z',
      resolutionDueAt: '2026-12-04T00:00:00.000Z',
      tags: ['delivery'],
    });
    expect(ticketMessages(ctx, t.id)).toMatchObject([
      { kind: 'customer', body: 'Where is order 42?' },
    ]);
    expect(types(ctx, ann.id)).toContain('ticket.created');
    // By email: the contact is found or created.
    const t2 = createTicket(ctx, { subject: 'Hi', email: 'New@Mail.example', sourceRef: 'x:1' });
    expect(t2).toMatchObject({ number: 1002, priority: 'normal', channel: 'manual' });
    expect(t2.contactId).toBe(findContactByEmail(ctx, 'new@mail.example')?.id);
    expect(err(() => createTicket(ctx, { subject: 'Again', sourceRef: 'x:1' })).code).toBe(
      'CONFLICT',
    );
    expect(createTicket(ctx, { subject: 'Nobody' }).contactId).toBeNull();
    expect(findTicketByNumber(ctx, 1002)?.id).toBe(t2.id);
    expect(findTicketByNumber(ctx, 9)).toBeNull();
    expect(err(() => getTicket(ctx, 'nope')).code).toBe('NOT_FOUND');
    expect(err(() => createTicket(ctx, { subject: ' ' })).code).toBe('VALIDATION');
    expect(err(() => createTicket(ctx, { subject: 'x', contactId: 'nope' })).code).toBe(
      'NOT_FOUND',
    );
    expect(createTicket(ctx, { subject: 'x', companyId: acme.id }).companyId).toBe(acme.id);
  });

  it('counts targets in business hours, with the business’s own targets', () => {
    const ctx = makeCtx();
    ctx.advance(16 * HOUR); // Thursday 16:00 UTC
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      timezone: 'Europe/London',
      businessHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
    });
    expect(getServicePolicy(ctx)).toEqual(DEFAULT_SERVICE_POLICY);
    saveServicePolicy(ctx, {
      ...DEFAULT_SERVICE_POLICY,
      normal: { firstResponseHours: 2, resolutionHours: 9 },
    });
    const t = createTicket(ctx, { subject: 'Help' });
    // 1 hour on Thursday, the next on Friday morning.
    expect(t.firstResponseDueAt).toBe('2026-12-04T10:00:00.000Z');
    // 1 hour Thursday + 8 hours Friday.
    expect(t.resolutionDueAt).toBe('2026-12-04T17:00:00.000Z');
    expect(
      err(() =>
        saveServicePolicy(ctx, {
          ...DEFAULT_SERVICE_POLICY,
          low: { firstResponseHours: 10, resolutionHours: 1 },
        }),
      ).message,
    ).toContain('resolution can not be due before the first reply');
  });

  it('tracks replies, waiting on the customer, solving and reopening', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@acme.io' });
    const t = createTicket(ctx, { subject: 'Broken vase', contactId: ann.id });
    ctx.advance(HOUR);
    replyToTicket(ctx, t.id, { body: 'Checking with the team', internal: true, author: 'Sam' });
    expect(getTicket(ctx, t.id)).toMatchObject({ status: 'open', firstRespondedAt: null });
    replyToTicket(ctx, t.id, { body: 'Sorry! Can you send a photo?', status: 'pending' });
    const waiting = getTicket(ctx, t.id);
    expect(waiting).toMatchObject({
      status: 'pending',
      firstRespondedAt: '2026-12-03T01:00:00.000Z',
      pendingSince: '2026-12-03T01:00:00.000Z',
    });
    // Ten hours waiting on the customer don't count against the 48-hour target.
    ctx.advance(10 * HOUR);
    addCustomerMessage(ctx, t.id, { body: 'Here it is', externalId: 'mail:1' });
    addCustomerMessage(ctx, t.id, { body: 'Here it is', externalId: 'mail:1' });
    const back = getTicket(ctx, t.id);
    expect(back).toMatchObject({ status: 'open', pendingSince: null });
    expect(back.resolutionDueAt).toBe('2026-12-05T10:00:00.000Z');
    replyToTicket(ctx, t.id, { body: 'A new vase is on its way', status: 'solved' });
    expect(getTicket(ctx, t.id)).toMatchObject({
      status: 'solved',
      solvedAt: '2026-12-03T11:00:00.000Z',
    });
    updateTicket(ctx, t.id, { status: 'closed' });
    expect(getTicket(ctx, t.id).closedAt).toBe('2026-12-03T11:00:00.000Z');
    addCustomerMessage(ctx, t.id, {
      body: 'It arrived broken too',
      at: new Date('2026-12-03T10:00:00Z'),
    });
    expect(getTicket(ctx, t.id)).toMatchObject({ status: 'open', solvedAt: null, closedAt: null });
    addCustomerMessage(ctx, t.id, { body: 'Hello?' });
    expect(ticketMessages(ctx, t.id).map((m) => m.kind)).toEqual([
      'note',
      'reply',
      'customer',
      'customer', // sent at 10:00, so shown before the 11:00 answer
      'reply',
      'customer',
    ]);
    expect(types(ctx, ann.id)).toEqual(
      expect.arrayContaining(['ticket.replied', 'ticket.pending', 'ticket.solved', 'ticket.open']),
    );
    expect(err(() => replyToTicket(ctx, t.id, { body: ' ' })).code).toBe('VALIDATION');
    expect(err(() => ticketMessages(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('changes priority, owner and tags', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const t = createTicket(ctx, { subject: 'Slow site' });
    ctx.advance(HOUR);
    updateTicket(ctx, t.id, { status: 'pending' });
    ctx.advance(HOUR);
    const u = updateTicket(ctx, t.id, {
      priority: 'urgent',
      assignee: 'Sam',
      tags: ['web'],
      subject: 'Site down',
      companyId: acme.id,
    });
    expect(u).toMatchObject({
      priority: 'urgent',
      assignee: 'Sam',
      tags: ['web'],
      subject: 'Site down',
      companyId: acme.id,
      // Urgent targets, from when the ticket was opened, plus the hour it waited.
      firstResponseDueAt: '2026-12-03T01:00:00.000Z',
      resolutionDueAt: '2026-12-03T09:00:00.000Z',
    });
    expect(updateTicket(ctx, t.id, { assignee: null, companyId: null })).toMatchObject({
      assignee: null,
      companyId: null,
    });
    expect(updateTicket(ctx, t.id, { status: 'pending' }).status).toBe('pending');
    expect(err(() => updateTicket(ctx, t.id, { companyId: 'nope' })).code).toBe('NOT_FOUND');
  });

  it('lists the most urgent first, with filters and pages', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@acme.io' });
    const low = createTicket(ctx, { subject: 'Low', priority: 'low', contactId: ann.id });
    const urgent = createTicket(ctx, { subject: 'Urgent', priority: 'urgent', assignee: 'Sam' });
    const normal = createTicket(ctx, { subject: 'Normal' });
    updateTicket(ctx, normal.id, { status: 'solved' });
    expect(listTickets(ctx).items.map((t) => t.subject)).toEqual(['Urgent', 'Normal', 'Low']);
    expect(listTickets(ctx, { status: ['new', 'open'] }).items.map((t) => t.id)).toEqual([
      urgent.id,
      low.id,
    ]);
    expect(listTickets(ctx, { assignee: 'Sam' }).items).toHaveLength(1);
    expect(listTickets(ctx, { assignee: null }).items).toHaveLength(2);
    expect(listTickets(ctx, { contactId: ann.id, priority: 'low' }).items).toHaveLength(1);
    const page1 = listTickets(ctx, { limit: 2 });
    expect(page1.nextCursor).toBe(normal.id);
    expect(
      listTickets(ctx, { limit: 2, after: page1.nextCursor ?? '' }).items.map((t) => t.id),
    ).toEqual([low.id]);
    expect(err(() => listTickets(ctx, { after: 'nope' })).code).toBe('VALIDATION');
  });

  it('flags missed targets once, and not while waiting on the customer', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@acme.io' });
    const a = createTicket(ctx, { subject: 'A', priority: 'urgent', contactId: ann.id });
    const b = createTicket(ctx, { subject: 'B', priority: 'urgent' });
    replyToTicket(ctx, b.id, { body: 'On it', status: 'pending' });
    expect(checkServiceTargets(ctx)).toEqual([]);
    ctx.advance(2 * HOUR);
    const late = checkServiceTargets(ctx);
    expect(late.map((t) => t.id)).toEqual([a.id]);
    expect(late[0]?.firstResponseBreachedAt).toBe('2026-12-03T02:00:00.000Z');
    expect(checkServiceTargets(ctx)).toEqual([]);
    ctx.advance(8 * HOUR);
    expect(checkServiceTargets(ctx).map((t) => t.resolutionBreachedAt)).toEqual([
      '2026-12-03T10:00:00.000Z',
    ]);
    expect(
      contactTimeline(ctx, ann.id).items.filter((e) => e.type === 'ticket.sla_breached'),
    ).toHaveLength(2);
  });

  it('opens tickets from a workflow step, once', async () => {
    const ctx = makeCtx();
    const reg = builtInActions();
    const ann = createContact(ctx, { email: 'ann@acme.io', firstName: 'Ann' });
    const wf = createWorkflow(ctx, reg, {
      name: 'Complaints',
      definition: {
        trigger: { type: 'manual' },
        entry: 't',
        nodes: [
          {
            id: 't',
            type: 'action',
            action: 'create_ticket',
            params: { subject: 'Call {{firstName}} back', priority: 'high', assignee: 'Sam' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, reg, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, reg);
    expect(listTickets(ctx).items).toMatchObject([
      { subject: 'Call Ann back', priority: 'high', assignee: 'Sam', contactId: ann.id },
    ]);
    const step = ctx.db.prepare('SELECT source_ref FROM tickets').get() as { source_ref: string };
    // Running the same step again (a retry) finds the same ticket.
    const action = reg.get('create_ticket');
    const ac = { ctx, contactId: ann.id, workflowId: wf.id, enrollmentId: 'e1' };
    const again = await action?.run({ ...ac, stepKey: step.source_ref.slice(3) }, { subject: 'x' });
    expect(again).toMatchObject({ number: 1001 });
    const bare = await action?.run({ ...ac, stepKey: 'other' }, { subject: 'Plain' });
    expect(bare).toMatchObject({ number: 1002 });
  });
});
