import { describe, expect, it } from 'vitest';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { listTasks } from '../src/crm/activities.js';
import { createSegment, deleteSegment } from '../src/crm/segments.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollSegment, nextScheduledRun, tick } from '../src/workflows/engine.js';
import { describeSchedule, nextRun, type ScheduleTrigger } from '../src/workflows/schedule.js';
import { createWorkflow, setWorkflowStatus, updateWorkflow } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const t = (over: Partial<ScheduleTrigger>): ScheduleTrigger => ({
  type: 'schedule',
  every: 'day',
  segmentId: 's',
  ...over,
});
const at = (s: string) => new Date(s);

describe('schedules', () => {
  it('finds the next run in the business time zone', () => {
    const from = at('2026-12-04T10:00:00Z'); // a Friday
    expect(nextRun(t({}), from).toISOString()).toBe('2026-12-05T09:00:00.000Z');
    expect(nextRun(t({ at: '11:30' }), from).toISOString()).toBe('2026-12-04T11:30:00.000Z');
    expect(nextRun(t({ at: '11:30' }), from, 'Europe/London').toISOString()).toBe(
      '2026-12-04T11:30:00.000Z',
    );
    expect(nextRun(t({ at: '09:00' }), from, 'America/New_York').toISOString()).toBe(
      '2026-12-04T14:00:00.000Z',
    );
    // Summer time in New York is an hour different.
    expect(
      nextRun(t({ at: '09:00' }), at('2026-07-01T00:00:00Z'), 'America/New_York').toISOString(),
    ).toBe('2026-07-01T13:00:00.000Z');
    expect(nextRun(t({ every: 'week' }), from).toISOString()).toBe('2026-12-07T09:00:00.000Z');
    expect(nextRun(t({ every: 'week', weekday: 5, at: '12:00' }), from).toISOString()).toBe(
      '2026-12-04T12:00:00.000Z',
    );
    expect(nextRun(t({ every: 'month' }), from).toISOString()).toBe('2027-01-01T09:00:00.000Z');
    expect(nextRun(t({ every: 'month', dayOfMonth: 4, at: '10:00' }), from).toISOString()).toBe(
      '2027-01-04T10:00:00.000Z',
    );
    expect(nextRun(t({ every: 'hour', at: '00:15' }), from).toISOString()).toBe(
      '2026-12-04T10:15:00.000Z',
    );
    expect(
      nextRun(t({ every: 'hour', at: '00:15' }), at('2026-12-04T10:20:00Z')).toISOString(),
    ).toBe('2026-12-04T11:15:00.000Z');
    // India is half an hour off the hour.
    expect(nextRun(t({ every: 'hour', at: '00:00' }), from, 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-04T10:30:00.000Z',
    );
    expect(nextRun(t({}), from, 'Not/AZone').toISOString()).toBe('2026-12-05T09:00:00.000Z');
    expect(describeSchedule(t({}))).toBe('every day at 09:00');
    expect(describeSchedule(t({ every: 'hour', at: '00:15' }))).toBe('every hour at 15 past');
    expect(describeSchedule(t({ every: 'week', weekday: 3 }))).toBe('every Wednesday at 09:00');
    expect(describeSchedule(t({ every: 'month', dayOfMonth: 2 }))).toBe(
      'on day 2 of every month at 09:00',
    );
  });

  it('runs for everyone in the list each time, and once after a missed run', async () => {
    const ctx = makeCtx();
    ctx.advance(at('2026-12-04T10:00:00Z').getTime() - ctx.now().getTime());
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
      timezone: 'Europe/London',
    });
    const registry = builtInActions();
    const ann = createContact(ctx, { email: 'ann@mail.example', lifecycleStage: 'customer' });
    createContact(ctx, { email: 'bo@mail.example', lifecycleStage: 'customer' });
    createContact(ctx, { email: 'cy@mail.example', lifecycleStage: 'lead' });
    const list = createSegment(ctx, {
      name: 'Customers',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
    });
    expect(() =>
      createWorkflow(ctx, registry, {
        name: 'Bad',
        definition: {
          trigger: { type: 'schedule', every: 'day', segmentId: 'nope' },
          entry: 'a',
          nodes: [
            { id: 'a', type: 'action', action: 'create_task', params: { title: 'x' }, next: null },
          ],
        },
      }),
    ).toThrow('no longer exists');
    const wf = createWorkflow(ctx, registry, {
      name: 'Daily check-in',
      definition: {
        trigger: { type: 'schedule', every: 'day', at: '12:00', segmentId: list.id },
        entry: 'a',
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'create_task',
            params: { title: 'Check in' },
            next: null,
          },
        ],
      },
    });
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-04T12:00:00.000Z');
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    // Switching on only sets the first time; nobody starts yet.
    await drain(ctx, registry);
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-04T12:00:00.000Z');
    expect(listTasks(ctx, {}).items).toHaveLength(0);

    ctx.advance(2 * 3_600_000); // 12:00
    await drain(ctx, registry);
    expect(listTasks(ctx, {}).items).toHaveLength(2);
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-05T12:00:00.000Z');

    // Three days pass with the computer off: it runs once, and everyone goes again.
    setContactArchived(ctx, ann.id, true);
    ctx.advance(3 * 86_400_000);
    await drain(ctx, registry);
    expect(listTasks(ctx, {}).items).toHaveLength(3);
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-08T12:00:00.000Z');

    // Changing the automation sets the next time again; a deleted list just skips its run.
    updateWorkflow(ctx, registry, wf.id, {
      definition: {
        trigger: { type: 'schedule', every: 'week', weekday: 2, segmentId: list.id },
        entry: 'a',
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'create_task',
            params: { title: 'Weekly' },
            next: null,
          },
        ],
      },
    });
    await tick(ctx, registry);
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-08T09:00:00.000Z');
    deleteSegment(ctx, list.id);
    ctx.advance(86_400_000);
    expect((await tick(ctx, registry)).enrolled).toBe(0);
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-15T09:00:00.000Z');
  });

  it('starts everyone in a list by hand, skipping people who are already in it', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    for (const n of ['a', 'b']) createContact(ctx, { email: `${n}@mail.example` });
    const list = createSegment(ctx, {
      name: 'All',
      filter: { field: 'email', op: 'contains', value: '@' },
    });
    const wf = createWorkflow(ctx, registry, {
      name: 'Hello',
      definition: {
        trigger: { type: 'manual' },
        entry: 'w',
        nodes: [{ id: 'w', type: 'wait', duration: { days: 1 }, next: null }],
      },
    });
    expect(() => enrollSegment(ctx, wf.id, list.id)).toThrow('not turned on');
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    expect(enrollSegment(ctx, wf.id, list.id)).toEqual({ enrolled: 2, skipped: 0 });
    expect(enrollSegment(ctx, wf.id, list.id)).toEqual({ enrolled: 0, skipped: 2 });
    expect(nextScheduledRun(ctx, wf.id)).toBeNull();
    await drain(ctx, registry);
  });
});
