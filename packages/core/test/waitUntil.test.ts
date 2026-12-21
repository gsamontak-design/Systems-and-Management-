import { describe, expect, it } from 'vitest';
import { createContact, updateContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { validateDefinition } from '../src/workflows/definition.js';
import { drain, enrollContact, enrollmentSteps, getEnrollment } from '../src/workflows/engine.js';
import { previewWorkflow } from '../src/workflows/preview.js';
import { waitUntilMoment } from '../src/workflows/schedule.js';
import { setErrorAutomation } from '../src/workflows/errorCatcher.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;
const registry = builtInActions();

// The test clock starts at 2026-12-03T00:00Z.
function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'B',
    fromEmail: 'b@b.example',
    postalAddress: '1 Main St',
    timezone: 'America/New_York',
  });
  defineCustomField(ctx, { objectType: 'contact', key: 'renewal', label: 'Renewal', type: 'date' });
  defineCustomField(ctx, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
  return ctx;
}
const flow = (settings: Record<string, unknown>) => ({
  trigger: { type: 'manual' },
  entry: 'until',
  nodes: [
    { id: 'until', type: 'wait_until', next: 'note', ...settings },
    { id: 'note', type: 'action', action: 'add_note', params: { text: 'Hello' }, next: null },
  ],
});

async function start(settings: Record<string, unknown>, renewal?: string) {
  const ctx = setup();
  const wf = createWorkflow(ctx, registry, { name: 'W', definition: flow(settings) });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const contact = createContact(ctx, {
    email: 'ann@mail.example',
    ...(renewal === undefined ? {} : { custom: { renewal } }),
  });
  const run = enrollContact(ctx, wf.id, contact.id);
  await drain(ctx, registry);
  return {
    ctx,
    contact,
    now: () => getEnrollment(ctx, run.id),
    log: () => enrollmentSteps(ctx, run.id).map((s) => s.outcome),
    preview: () => previewWorkflow(ctx, registry, flow(settings), contact.id).steps,
  };
}

describe('wait until a date', () => {
  it('works out the moment in the business time zone', () => {
    const at = (w: Parameters<typeof waitUntilMoment>[0], custom = {}, zone = 'America/New_York') =>
      waitUntilMoment(w, custom, zone)?.toISOString() ?? null;
    expect(at({ date: '2027-01-01' })).toBe('2027-01-01T14:00:00.000Z');
    expect(at({ date: '2027-07-01', at: '18:30' })).toBe('2027-07-01T22:30:00.000Z');
    expect(at({ date: '2027-03-01', offsetDays: -1, at: '00:00' }, {}, 'Nowhere/X')).toBe(
      '2027-02-28T00:00:00.000Z',
    );
    expect(at({ field: 'custom.renewal', offsetDays: 2 }, { renewal: '2026-12-31' })).toBe(
      '2027-01-02T14:00:00.000Z',
    );
    expect(at({ field: 'custom.renewal' })).toBeNull();
  });

  it('waits for a set day, then goes on', async () => {
    const r = await start({ date: '2026-12-10', at: '10:00', ifPassed: 'leave' });
    expect(r.now()).toMatchObject({ status: 'active', wakeAt: '2026-12-10T15:00:00.000Z' });
    expect(r.preview()[0]?.says).toBe('Wait until 10 December 2026 at 10:00');
    r.ctx.advance(8 * DAY);
    await drain(r.ctx, registry);
    expect(r.now().status).toBe('completed');
    expect(r.log()).toEqual(['enrolled', 'waiting', 'date_reached', 'done', 'completed']);
  });

  it('goes on waiting when the date in their record is moved later', async () => {
    const r = await start(
      { field: 'custom.renewal', offsetDays: -3, ifPassed: 'leave' },
      '2026-12-10',
    );
    updateContact(r.ctx, r.contact.id, { custom: { renewal: '2026-12-20' } });
    r.ctx.advance(6 * DAY);
    await drain(r.ctx, registry);
    expect(r.now()).toMatchObject({ status: 'active', wakeAt: '2026-12-17T14:00:00.000Z' });
    updateContact(r.ctx, r.contact.id, { custom: { renewal: null } });
    r.ctx.advance(20 * DAY);
    await drain(r.ctx, registry);
    expect(r.now().status).toBe('exited');
  });

  it('carries on or leaves when the date has passed or is empty', async () => {
    const field = { field: 'custom.renewal' };
    const on = await start({ ...field, ifPassed: 'continue' }, '2026-01-01');
    expect(on.log()).toEqual(['enrolled', 'date_passed', 'done', 'completed']);
    expect(on.preview().map((s) => s.says)).toEqual([
      '1 January 2026 at 09:00 has passed: carry on',
      'Add a note',
    ]);
    const left = await start({ ...field, ifPassed: 'leave' }, '2026-01-01');
    expect(left.now().status).toBe('exited');
    const empty = await start({ ...field, ifPassed: 'leave' });
    expect(empty.now().status).toBe('exited');
    expect(empty.preview().map((s) => s.says)).toEqual([
      'Their date is empty: leave the automation',
    ]);
    expect((await start({ ...field, ifPassed: 'continue' })).now().status).toBe('completed');
  });

  it('needs one real date, a real date field and a choice for when it has passed', () => {
    const ctx = setup();
    const save = (s: Record<string, unknown>) => () => validateDefinition(ctx, flow(s), registry);
    const ifPassed = 'leave';
    expect(save({ ifPassed })).toThrow(/either a date or a date field/);
    expect(save({ ifPassed, date: '2027-01-01', field: 'custom.renewal' })).toThrow(/either/);
    expect(save({ ifPassed, date: '2027-02-31' })).toThrow();
    expect(save({ ifPassed, field: 'custom.plan' })).toThrow(/no date field called "plan"/);
    expect(save({ date: '2027-01-01' })).toThrow();
    expect(save({ ifPassed, date: '2027-01-01', offsetDays: 366 })).toThrow();
    expect(save({ ifPassed, field: 'custom.renewal' })).not.toThrow();
  });
});

describe('stop with an error', () => {
  const stopFlow = {
    trigger: { type: 'manual' },
    entry: 'stop',
    nodes: [
      {
        id: 'stop',
        type: 'action',
        action: 'stop_with_error',
        params: { message: 'No budget from {{firstName}}' },
        next: 'after',
        onError: 'after',
      },
      { id: 'after', type: 'action', action: 'add_note', params: { text: 'x' }, next: null },
    ],
  };

  it('fails at once with the message, and starts the automation for failures', async () => {
    const ctx = setup();
    const catcher = createWorkflow(ctx, registry, {
      name: 'Catcher',
      definition: {
        trigger: { type: 'manual' },
        entry: 'n',
        nodes: [
          {
            id: 'n',
            type: 'action',
            action: 'update_contact',
            params: { source: 'caught' },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, catcher.id, 'active');
    setErrorAutomation(ctx, catcher.id);
    const wf = createWorkflow(ctx, registry, { name: 'W', definition: stopFlow });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
    const run = enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, registry);
    expect(getEnrollment(ctx, run.id).status).toBe('failed');
    const log = enrollmentSteps(ctx, run.id);
    expect(log.map((s) => s.outcome)).toEqual(['enrolled', 'failed']);
    expect(log[1]).toMatchObject({ nodeId: 'stop', detail: { error: 'No budget from Ann' } });
    expect(ctx.db.prepare('SELECT source FROM contacts').pluck().get()).toBe('caught');
    expect(previewWorkflow(ctx, registry, stopFlow, ann.id).steps).toHaveLength(1);
  });

  it('keeps the message as written when its tags are all empty', async () => {
    const ctx = setup();
    const definition = structuredClone(stopFlow);
    for (const n of definition.nodes)
      if (n.id === 'stop') n.params = { message: '{{custom.plan}}' };
    const wf = createWorkflow(ctx, registry, { name: 'W', definition });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const run = enrollContact(ctx, wf.id, createContact(ctx, { email: 'a@b.example' }).id);
    await drain(ctx, registry);
    expect(enrollmentSteps(ctx, run.id).at(-1)?.detail.error).toBe('{{custom.plan}}');
  });
});
