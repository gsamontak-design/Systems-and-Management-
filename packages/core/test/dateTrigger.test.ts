import { describe, expect, it } from 'vitest';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { contactRuns, nextScheduledRun, tick } from '../src/workflows/engine.js';
import { describeDateTrigger, dueDateKeys, type DateTrigger } from '../src/workflows/schedule.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const wait = [{ id: 'w', type: 'wait', duration: { days: 1 }, next: null }];

describe('automations that start on a date in each record', () => {
  it('works out which dates are due', () => {
    const t: DateTrigger = { type: 'date', field: 'custom.renewal', daysBefore: 3 };
    expect(dueDateKeys(t, new Date('2026-12-30T10:00:00Z'))).toEqual(['2027-01-02']);
    expect(dueDateKeys({ ...t, daysBefore: -1 }, new Date('2026-12-30T10:00:00Z'))).toEqual([
      '2026-12-29',
    ]);
    const yearly: DateTrigger = { type: 'date', field: 'custom.birthday', yearly: true };
    expect(dueDateKeys(yearly, new Date('2027-02-28T10:00:00Z'))).toEqual(['02-28', '02-29']);
    expect(dueDateKeys(yearly, new Date('2028-02-28T10:00:00Z'))).toEqual(['02-28']);
    // The business's time zone decides the day.
    expect(dueDateKeys(yearly, new Date('2026-12-03T23:30:00Z'), 'Pacific/Auckland')).toEqual([
      '12-04',
    ]);
    expect(describeDateTrigger(t, 'Renewal date')).toBe(
      "3 days before each person's Renewal date, at 09:00",
    );
    expect(describeDateTrigger({ ...yearly, at: '08:00' })).toBe(
      "on each person's birthday, at 08:00, every year",
    );
    expect(describeDateTrigger({ ...t, daysBefore: -1 })).toBe(
      "1 day after each person's renewal, at 09:00",
    );
  });

  it('starts each person on their day, every year, and catches up missed days', async () => {
    const ctx = makeCtx(); // Thursday 3 December 2026, midnight UTC
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'birthday',
      label: 'Birthday',
      type: 'date',
    });
    defineCustomField(ctx, { objectType: 'contact', key: 'note', label: 'Note', type: 'text' });
    const registry = builtInActions();
    const make = (trigger: unknown) =>
      createWorkflow(ctx, registry, {
        name: `Birthday ${String(Math.random())}`,
        definition: { trigger, entry: 'w', nodes: wait },
      });
    expect(() => make({ type: 'date', field: 'custom.note' })).toThrow('no date field');
    expect(() => make({ type: 'date', field: 'custom.nope' })).toThrow('no date field');

    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      custom: { birthday: '1990-12-04' },
    });
    const bo = createContact(ctx, { email: 'bo@mail.example', custom: { birthday: '1985-12-06' } });
    createContact(ctx, { email: 'cy@mail.example' });
    const wf = make({ type: 'date', field: 'custom.birthday', yearly: true, at: '09:00' });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    await tick(ctx, registry); // picks up the first time
    expect(nextScheduledRun(ctx, wf.id)).toBe('2026-12-03T09:00:00.000Z');

    ctx.advance(DAY + 9 * HOUR); // 4 December, 09:00: Ann's birthday
    expect((await tick(ctx, registry)).enrolled).toBe(1);
    expect(contactRuns(ctx, ann.id)).toHaveLength(1);
    expect((await tick(ctx, registry)).enrolled).toBe(0);

    // SAM is off for two days; Bo's birthday on the 6th is caught up on the 7th.
    ctx.advance(3 * DAY);
    expect((await tick(ctx, registry)).enrolled).toBe(1);
    expect(contactRuns(ctx, bo.id)).toHaveLength(1);

    // A year on, Ann starts again.
    ctx.advance(362 * DAY);
    expect((await tick(ctx, registry)).enrolled).toBe(1);
    expect(contactRuns(ctx, ann.id)).toHaveLength(2);
    // Archived people are left out.
    setContactArchived(ctx, bo.id, true);
    ctx.advance(2 * DAY);
    expect((await tick(ctx, registry)).enrolled).toBe(0);
  });

  it('can start a few days before a one-off date', async () => {
    const ctx = makeCtx();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'renewal',
      label: 'Renewal',
      type: 'date',
    });
    const registry = builtInActions();
    const wf = createWorkflow(ctx, registry, {
      name: 'Renewal reminder',
      definition: {
        trigger: { type: 'date', field: 'custom.renewal', daysBefore: 7, at: '08:00' },
        entry: 'w',
        nodes: wait,
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      custom: { renewal: '2026-12-10' },
    });
    const old = createContact(ctx, {
      email: 'old@mail.example',
      custom: { renewal: '2025-12-10' },
    });
    await tick(ctx, registry);
    ctx.advance(8 * HOUR); // 3 December, 08:00: a week before the 10th
    await tick(ctx, registry);
    expect(contactRuns(ctx, ann.id)).toHaveLength(1);
    expect(contactRuns(ctx, old.id)).toHaveLength(0);
  });
});
