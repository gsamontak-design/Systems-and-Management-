import { describe, expect, it } from 'vitest';
import { sendBlocker } from '../src/channels/consent.js';
import { addNote, createTask } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { recordEvent } from '../src/events/events.js';
import { dailyActions, setAsideAction } from '../src/insights/nextActions.js';
import { recomputeScores, createScoreRule } from '../src/insights/scoring.js';
import { createInvoice, issueInvoice } from '../src/revenue/invoices.js';
import { saveRenewal } from '../src/revenue/renewals.js';
import { createContract } from '../src/service/contracts.js';
import { createTicket } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { firstSteps, skipFirstStep } from '../src/start/firstSteps.js';
import { addSampleData } from '../src/start/sampleData.js';
import { createFirstOwner } from '../src/team/users.js';
import { createSegment } from '../src/crm/segments.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = () => {
  const ctx = makeCtx();
  const me = createFirstOwner(ctx, {
    email: 'me@bloom.example',
    name: 'Me',
    password: 'a long password 1',
  });
  return { ctx, me: me.id };
};
const kinds = (ctx: TestCtx, me: string) => dailyActions(ctx, me).map((a) => a.kind);

describe('what to do next', () => {
  it('has nothing to say in an empty SAM', () => {
    const { ctx, me } = start();
    expect(dailyActions(ctx, me)).toEqual([]);
  });

  it('ranks across everyone, each with a plain reason', () => {
    const { ctx, me } = start();
    const ann = createContact(ctx, {
      email: 'ann@lee.example',
      firstName: 'Ann',
      lifecycleStage: 'lead',
    });
    const bo = createContact(ctx, { email: 'bo@chen.example', firstName: 'Bo' });
    createScoreRule(ctx, { name: 'Filled in a form', eventType: 'form.submitted', points: 30 });
    createDeal(ctx, { name: 'Wedding', contactId: bo.id, amount: 100 });
    createDeal(ctx, { name: 'Old date', closeDate: '2026-12-05' });
    const inv = createInvoice(ctx, {
      contactId: bo.id,
      dueDays: 1,
      lines: [{ name: 'Roses', unitPrice: 250, quantity: 1 }],
    });
    issueInvoice(ctx, inv.id);
    ctx.advance(20 * DAY);
    createContract(ctx, {
      name: 'Care',
      contactId: bo.id,
      startsOn: '2026-01-01',
      endsOn: '2026-12-31',
      unit: 'hours',
      included: 60,
      period: 'month',
    });
    recordEvent(ctx, { type: 'form.submitted', contactId: ann.id });
    recomputeScores(ctx);
    createTicket(ctx, { subject: 'Broken vase', contactId: bo.id });
    ctx.advance(3 * DAY);
    recordEvent(ctx, { type: 'email.replied', contactId: bo.id });
    ctx.db
      .prepare(
        `INSERT INTO chats (id, visitor_name, status, created_at, last_message_at) VALUES ('ch', 'Cy', 'open', ?, ?)`,
      )
      .run(ctx.now().toISOString(), ctx.now().toISOString());
    ctx.db
      .prepare(
        `INSERT INTO chat_messages (id, chat_id, direction, text, status, created_at) VALUES ('m', 'ch', 'in', 'Hi', 'received', ?)`,
      )
      .run(ctx.now().toISOString());
    ctx.advance(2 * HOUR);

    const list = dailyActions(ctx, me);
    expect(list.map((a) => a.title)).toEqual([
      'Answer ticket #1001 “Broken vase”',
      'Reply to Bo',
      'Answer Cy in the website chat',
      'Ask Bo for $250.00',
      'Talk to Bo about renewing',
      'Move “Wedding” along',
      'Move “Old date” along',
      'Get in touch with Ann',
    ]);
    const why = list.map((a) => a.why);
    expect(why[0]).toMatch(/past its target$/);
    expect(why[1]).toBe('Their email has waited 2 hours');
    expect(why[3]).toBe('INV-1001 was due 3 weeks ago');
    expect(why[4]).toBe('The contract “Care” ends in 5 days');
    expect(why[5]).toBe('The last thing that happened was 3 weeks ago');
    expect(why[6]).toBe('It was meant to close 3 weeks ago');
    expect(why[7]).toBe('A hot lead (30 points: filled in a form)');

    // Doing something about it takes it off.
    addNote(ctx, { body: 'Called', contactId: ann.id });
    expect(kinds(ctx, me)).not.toContain('lead');
  });

  it('warns before a ticket is late, and follows a renewal once', () => {
    const { ctx, me } = start();
    createTicket(ctx, { subject: 'Soon', priority: 'urgent' });
    expect(dailyActions(ctx, me)[0]?.why).toMatch(/^Its target is in/);
    const ann = createContact(ctx, { firstName: 'Ann' });
    const c = createContract(ctx, {
      name: 'Care',
      contactId: ann.id,
      startsOn: '2026-01-01',
      endsOn: '2026-12-20',
      unit: 'tickets',
      included: 5,
      period: 'month',
    });
    saveRenewal(ctx, { contractId: c.id }, { daysBefore: 16 });
    const renewals = dailyActions(ctx, me).filter((a) => a.kind === 'renewal');
    expect(renewals.map((a) => a.why)).toEqual(['“Care” comes up for renewal tomorrow']);
  });

  it('puts lines off or away for one person, until something new happens', () => {
    const { ctx, me } = start();
    const bo = createContact(ctx, { firstName: 'Bo' });
    recordEvent(ctx, { type: 'email.replied', contactId: bo.id });
    const key = dailyActions(ctx, me)[0]?.key ?? '';
    setAsideAction(ctx, me, { key, days: 1 });
    expect(dailyActions(ctx, me)).toEqual([]);
    expect(dailyActions(ctx, 'someone else')).toHaveLength(1);
    ctx.advance(DAY);
    expect(dailyActions(ctx, me)).toHaveLength(1);
    setAsideAction(ctx, me, { key, days: null });
    ctx.advance(5 * DAY);
    expect(dailyActions(ctx, me)).toEqual([]);
    recordEvent(ctx, { type: 'email.replied', contactId: bo.id });
    expect(dailyActions(ctx, me)).toHaveLength(1);
    expect(() => {
      setAsideAction(ctx, me, { key, days: 0 });
    }).toThrow('Invalid choice');
  });

  it('leaves a deal alone while a to-do is planned for it', () => {
    const { ctx, me } = start();
    const d = createDeal(ctx, { name: 'Wedding' });
    ctx.advance(15 * DAY);
    expect(kinds(ctx, me)).toEqual(['deal']);
    createTask(ctx, {
      title: 'Call',
      dealId: d.id,
      dueAt: new Date(ctx.now().getTime() + DAY).toISOString(),
    });
    expect(kinds(ctx, me)).toEqual([]);
  });
});

describe('first steps', () => {
  it('knows what is done, lets people skip, and finishes', () => {
    const { ctx } = start();
    const states = () => firstSteps(ctx).steps.map((s) => s.state);
    expect(states()).toEqual(['todo', 'todo', 'todo', 'todo']);
    // Sample customers are not the business's own.
    addSampleData(ctx);
    expect(states()).toEqual(['todo', 'todo', 'todo', 'todo']);
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    expect(skipFirstStep(ctx, 'mailbox').steps.map((s) => s.state)).toEqual([
      'done',
      'skipped',
      'todo',
      'todo',
    ]);
    createContact(ctx, { firstName: 'Ann' });
    createSegment(ctx, {
      name: 'Leads',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
    });
    ctx.db
      .prepare("INSERT INTO workspace_meta (key, value) VALUES ('mailbox_account', '{}')")
      .run();
    expect(states()).toEqual(['done', 'done', 'done', 'done']);
    expect(firstSteps(ctx).finished).toBe(true);
  });

  it('can be put away as a whole', () => {
    const { ctx } = start();
    expect(skipFirstStep(ctx, 'all').finished).toBe(true);
    expect(() => skipFirstStep(ctx, 'dance' as 'all')).toThrow('Invalid step');
  });
});

it('sendBlocker still names other reasons for real people', () => {
  const { ctx } = start();
  expect(
    sendBlocker(ctx, createContact(ctx, { firstName: 'Bo' }).id, 'email', 'transactional'),
  ).toContain('no email');
});
