import { describe, expect, it } from 'vitest';
import {
  addNote,
  createTask,
  deleteNote,
  deleteTask,
  getNote,
  getTask,
  listNotes,
  listTasks,
  setTaskDone,
  takeDueReminders,
  updateNote,
  updateTask,
} from '../src/crm/activities.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { isSamError } from '../src/errors.js';
import { companyTimeline, contactTimeline, dealTimeline } from '../src/events/events.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const HOUR = 3_600_000;

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return isSamError(error) ? error.code : 'OTHER';
  }
  return 'NONE';
}

describe('tasks', () => {
  it('are created on records, show on their timelines, and can be done and reopened', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const deal = createDeal(ctx, { name: 'Big order', contactId: ann.id });
    const t = createTask(ctx, {
      title: '  Call Ann  ',
      details: 'Ask about the order',
      priority: 'high',
      dueAt: '2026-12-04T09:00:00+01:00',
      contactId: ann.id,
      companyId: acme.id,
      dealId: deal.id,
    });
    expect(t).toMatchObject({
      title: 'Call Ann',
      status: 'open',
      priority: 'high',
      dueAt: '2026-12-04T08:00:00.000Z',
      remindAt: null,
    });
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('task.created');
    expect(companyTimeline(ctx, acme.id).items.map((e) => e.type)).toContain('task.created');
    expect(dealTimeline(ctx, deal.id).items.map((e) => e.type)).toContain('task.created');

    ctx.advance(HOUR);
    const done = setTaskDone(ctx, t.id, true);
    expect(done.status).toBe('done');
    expect(done.completedAt).toBe('2026-12-03T01:00:00.000Z');
    expect(setTaskDone(ctx, t.id, true)).toEqual(done); // already done: nothing changes
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('task.completed');
    const reopened = setTaskDone(ctx, t.id, false);
    expect(reopened).toMatchObject({ status: 'open', completedAt: null });
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('task.reopened');
  });

  it('can be personal to-dos with no record, and are checked', () => {
    const ctx = makeCtx();
    const t = createTask(ctx, { title: 'Order stamps' });
    expect(t).toMatchObject({ contactId: null, priority: 'normal', details: null });
    setTaskDone(ctx, t.id, true);
    expect(code(() => createTask(ctx, { title: ' ' }))).toBe('VALIDATION');
    expect(code(() => createTask(ctx, { title: 'x', dueAt: 'tomorrow' }))).toBe('VALIDATION');
    expect(code(() => createTask(ctx, { title: 'x', contactId: 'nope' }))).toBe('NOT_FOUND');
    expect(code(() => createTask(ctx, { title: 'x', companyId: 'nope' }))).toBe('NOT_FOUND');
    expect(code(() => createTask(ctx, { title: 'x', dealId: 'nope' }))).toBe('NOT_FOUND');
    expect(code(() => getTask(ctx, 'nope'))).toBe('NOT_FOUND');
    deleteTask(ctx, t.id);
    expect(
      code(() => {
        deleteTask(ctx, t.id);
      }),
    ).toBe('NOT_FOUND');
  });

  it('can be changed, and a new reminder time means a new reminder', () => {
    const ctx = makeCtx();
    const t = createTask(ctx, { title: 'Send proposal', remindAt: '2026-12-03T00:30:00Z' });
    ctx.advance(HOUR);
    expect(takeDueReminders(ctx).map((r) => r.id)).toEqual([t.id]);
    expect(takeDueReminders(ctx)).toEqual([]);
    const same = updateTask(ctx, t.id, { title: 'Send the proposal', details: 'v2' });
    expect(same).toMatchObject({ title: 'Send the proposal', details: 'v2' });
    expect(same.remindedAt).not.toBeNull();
    const moved = updateTask(ctx, t.id, {
      remindAt: '2026-12-03T02:00:00Z',
      priority: 'low',
      details: null,
    });
    expect(moved).toMatchObject({ remindedAt: null, priority: 'low', details: null });
    expect(updateTask(ctx, t.id, { dueAt: null }).dueAt).toBeNull();
    ctx.advance(HOUR);
    expect(takeDueReminders(ctx)).toHaveLength(1);
    expect(code(() => updateTask(ctx, t.id, { title: '' }))).toBe('VALIDATION');
  });

  it('reminds only open tasks, once, on their timelines', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const soon = createTask(ctx, {
      title: 'A',
      remindAt: '2026-12-03T00:10:00Z',
      contactId: ann.id,
    });
    const later = createTask(ctx, { title: 'B', remindAt: '2026-12-05T00:00:00Z' });
    const finished = createTask(ctx, { title: 'C', remindAt: '2026-12-03T00:05:00Z' });
    setTaskDone(ctx, finished.id, true);
    ctx.advance(HOUR);
    const due = takeDueReminders(ctx);
    expect(due.map((t) => t.id)).toEqual([soon.id]);
    expect(due[0]?.remindedAt).toBe('2026-12-03T01:00:00.000Z');
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('task.reminder');
    expect(getTask(ctx, later.id).remindedAt).toBeNull();
  });

  it('list earliest due first, filter, and page', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const c = createTask(ctx, { title: 'no date', contactId: ann.id });
    const b = createTask(ctx, { title: 'later', dueAt: '2026-12-10T00:00:00Z' });
    const a = createTask(ctx, {
      title: 'overdue',
      dueAt: '2026-12-01T00:00:00Z',
      contactId: ann.id,
    });
    const d = createTask(ctx, { title: 'no date 2' });
    expect(listTasks(ctx).items.map((t) => t.id)).toEqual([a.id, b.id, c.id, d.id]);
    expect(listTasks(ctx, { dueBefore: '2026-12-03T00:00:00Z' }).items.map((t) => t.id)).toEqual([
      a.id,
    ]);
    expect(listTasks(ctx, { contactId: ann.id }).items.map((t) => t.id)).toEqual([a.id, c.id]);
    setTaskDone(ctx, b.id, true);
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(3);
    expect(listTasks(ctx, { status: 'done' }).items.map((t) => t.id)).toEqual([b.id]);
    const p1 = listTasks(ctx, { limit: 2 });
    expect(p1.items.map((t) => t.id)).toEqual([a.id, b.id]);
    const p2 = listTasks(ctx, { limit: 2, after: p1.nextCursor ?? '' });
    expect(p2.items.map((t) => t.id)).toEqual([c.id, d.id]);
    expect(p2.nextCursor).toBeNull();
    const p3 = listTasks(ctx, { limit: 1, after: c.id });
    expect(p3.items.map((t) => t.id)).toEqual([d.id]);
    expect(listTasks(ctx, { companyId: 'x', dealId: 'y' }).items).toEqual([]);
    expect(code(() => listTasks(ctx, { limit: 0 }))).toBe('VALIDATION');
  });

  it('can be created by a workflow step', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const wf = createWorkflow(ctx, registry, {
      name: 'Follow up',
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'create_task',
            params: { title: 'Call', dueInDays: 2, priority: 'high' },
            next: 'b',
          },
          {
            id: 'b',
            type: 'action',
            action: 'create_task',
            params: { title: 'Thank-you card' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, registry);
    const tasks = listTasks(ctx, { contactId: ann.id }).items;
    expect(tasks.map((t) => [t.title, t.dueAt, t.remindAt, t.priority])).toEqual([
      ['Call', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z', 'high'],
      ['Thank-you card', null, null, 'normal'],
    ]);
  });
});

describe('notes', () => {
  it('are added to records, pinned ones first, and show on the timeline', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const acme = createCompany(ctx, { name: 'Acme' });
    const deal = createDeal(ctx, { name: 'Deal' });
    const n1 = addNote(ctx, { body: 'Likes roses', contactId: ann.id });
    const n2 = addNote(ctx, { body: 'x'.repeat(300), contactId: ann.id });
    const n3 = addNote(ctx, { body: 'VIP', contactId: ann.id, pinned: true });
    expect(listNotes(ctx, { contactId: ann.id }).map((n) => n.id)).toEqual([n3.id, n2.id, n1.id]);
    const added = contactTimeline(ctx, ann.id).items.find((e) => e.properties.noteId === n2.id);
    expect(String(added?.properties.preview)).toHaveLength(140);
    addNote(ctx, { body: 'Company note', companyId: acme.id });
    addNote(ctx, { body: 'Deal note', dealId: deal.id });
    expect(listNotes(ctx, { companyId: acme.id })).toHaveLength(1);
    expect(listNotes(ctx, { dealId: deal.id })[0]?.body).toBe('Deal note');
  });

  it('can be edited, pinned and deleted, and must belong to a record', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const n = addNote(ctx, { body: 'Draft', contactId: ann.id });
    ctx.advance(1000);
    const u = updateNote(ctx, n.id, { body: 'Final' });
    expect(u).toMatchObject({ body: 'Final', pinned: false });
    expect(u.updatedAt > n.updatedAt).toBe(true);
    expect(updateNote(ctx, n.id, { pinned: true }).pinned).toBe(true);
    expect(getNote(ctx, n.id).body).toBe('Final');
    expect(code(() => updateNote(ctx, n.id, { body: '  ' }))).toBe('VALIDATION');
    expect(code(() => addNote(ctx, { body: 'Floating' }))).toBe('VALIDATION');
    deleteNote(ctx, n.id);
    expect(code(() => getNote(ctx, n.id))).toBe('NOT_FOUND');
    expect(
      code(() => {
        deleteNote(ctx, n.id);
      }),
    ).toBe('NOT_FOUND');
  });
});
