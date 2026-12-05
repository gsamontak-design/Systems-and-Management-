import { describe, expect, it } from 'vitest';
import { createTask, getTask, listTasks, setTaskDone, updateTask } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

describe('repeating tasks', () => {
  it('makes the next one when done, once, due after today', () => {
    const ctx = makeCtx(); // 3 December 2026
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    expect(() => createTask(ctx, { title: 'Water plants', repeat: 'week' })).toThrow(
      'needs a due date',
    );
    const t = createTask(ctx, {
      title: 'Check in with Ann',
      contactId: ann.id,
      priority: 'high',
      dueAt: '2026-12-04T09:00:00.000Z',
      remindAt: '2026-12-04T08:00:00.000Z',
      repeat: 'week',
    });
    expect(t.repeat).toBe('week');
    setTaskDone(ctx, t.id, true);
    const open = listTasks(ctx, { status: 'open' }).items;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      title: 'Check in with Ann',
      contactId: ann.id,
      priority: 'high',
      dueAt: '2026-12-11T09:00:00.000Z',
      remindAt: '2026-12-11T08:00:00.000Z',
      repeat: 'week',
    });
    // Reopened and done again: no second copy.
    setTaskDone(ctx, t.id, false);
    setTaskDone(ctx, t.id, true);
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(1);

    // Done late: the next one is the first one after today.
    const daily = createTask(ctx, {
      title: 'Post on social',
      dueAt: '2026-11-20T10:00:00.000Z',
      repeat: 'day',
    });
    setTaskDone(ctx, daily.id, true);
    const nextDaily = listTasks(ctx, { status: 'open' }).items.find(
      (x) => x.title === 'Post on social',
    );
    expect(nextDaily?.dueAt).toBe('2026-12-03T10:00:00.000Z');

    // Monthly on the 31st falls on the month's last day.
    ctx.advance(-60 * DAY);
    const monthly = createTask(ctx, {
      title: 'Send statements',
      dueAt: '2027-01-31T09:00:00.000Z',
      repeat: 'month',
    });
    setTaskDone(ctx, monthly.id, true);
    const nextMonthly = listTasks(ctx, { status: 'open' }).items.find(
      (x) => x.title === 'Send statements',
    );
    expect(nextMonthly?.dueAt).toBe('2027-02-28T09:00:00.000Z');

    // Changing a task: repeat can be turned off, and needs a due date while on.
    expect(() => updateTask(ctx, monthly.id, { dueAt: null })).toThrow('needs a due date');
    expect(updateTask(ctx, monthly.id, { repeat: null }).repeat).toBeNull();
    const plain = createTask(ctx, { title: 'Once' });
    setTaskDone(ctx, plain.id, true);
    expect(getTask(ctx, plain.id).repeat).toBeNull();
    expect(listTasks(ctx, { status: 'open' }).items.some((x) => x.title === 'Once')).toBe(false);
  });
});
