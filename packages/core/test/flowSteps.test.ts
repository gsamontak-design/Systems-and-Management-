import { describe, expect, it } from 'vitest';
import { listNotes } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { builtInActions } from '../src/workflows/actions.js';
import { contactRuns, drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const step = (
  id: string,
  action: string,
  params: Record<string, unknown>,
  next: string | null,
) => ({
  id,
  type: 'action',
  action,
  params,
  next,
});

describe('steps for other automations, notes and deals', () => {
  it('starts and stops other automations, adds a note and moves the deal', async () => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const make = (name: string, nodes: unknown[], on = true) => {
      const wf = createWorkflow(ctx, registry, {
        name,
        definition: { trigger: { type: 'manual' }, entry: (nodes[0] as { id: string }).id, nodes },
      });
      if (on) setWorkflowStatus(ctx, registry, wf.id, 'active');
      return wf;
    };
    const nurture = make('Nurture', [
      { id: 'w', type: 'wait', duration: { days: 30 }, next: null },
    ]);
    const sales = make('Sales sequence', [
      { id: 'w', type: 'wait', duration: { days: 30 }, next: null },
    ]);
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const old = createDeal(ctx, { name: 'Old', contactId: ann.id });
    const deal = createDeal(ctx, { name: 'Wedding', contactId: ann.id });
    enrollContact(ctx, sales.id, ann.id);
    enrollContact(ctx, nurture.id, ann.id);

    const bought = make('Bought', [
      step('stop', 'stop_automations', { automation: 'sales SEQUENCE' }, 'start'),
      step('start', 'start_automation', { automation: 'Nurture' }, 'note'),
      step('note', 'add_note', { text: 'Bought, {{firstName}}!' }, 'move'),
      step('move', 'move_deal', { stage: 'won' }, null),
    ]);
    enrollContact(ctx, bought.id, ann.id);
    await drain(ctx, registry);

    const runs = contactRuns(ctx, ann.id);
    const of = (id: string) => runs.find((r) => r.workflowId === id);
    expect(of(sales.id)).toMatchObject({ status: 'exited' });
    expect(of(nurture.id)?.status).toBe('active'); // already in it: left alone
    expect(listNotes(ctx, { contactId: ann.id }).map((n) => n.body)).toEqual(['Bought, Ann!']);
    expect(getDeal(ctx, deal.id).closedAt).not.toBeNull();

    // Stopping all others, then nothing left to move.
    const all = make('Stop all', [
      step('stop', 'stop_automations', {}, 'move'),
      step('move', 'move_deal', { stage: 'Won' }, null),
    ]);
    enrollContact(ctx, all.id, ann.id);
    await drain(ctx, registry);
    expect(contactRuns(ctx, ann.id).filter((r) => r.status === 'active')).toEqual([]);

    // Mistakes fail the step.
    const action = (name: string) => {
      const a = registry.get(name);
      if (a === undefined) throw new Error(name);
      return (params: Record<string, unknown>, workflowId = 'x') =>
        a.run(
          { ctx, contactId: ann.id, workflowId, enrollmentId: 'e', stepKey: 's' },
          a.params.parse(params),
        );
    };
    expect(() => action('start_automation')({ automation: 'Nope' })).toThrow(
      'no automation called "Nope"',
    );
    expect(() => action('start_automation')({ automation: 'Nurture' }, nurture.id)).toThrow(
      'cannot start itself',
    );
    const off = make('Off', [{ id: 'w', type: 'wait', duration: { days: 1 }, next: null }], false);
    expect(() => action('start_automation')({ automation: off.id })).toThrow('not turned on');
    expect(action('start_automation')({ automation: 'Nurture' })).toHaveProperty('started');
    expect(action('move_deal')({ stage: 'Won' })).toEqual({ dealId: null });
    expect(getDeal(ctx, old.id).closedAt).not.toBeNull();
    const next = createDeal(ctx, { name: 'Next', contactId: ann.id });
    expect(() => action('move_deal')({ stage: 'Moon' })).toThrow('no stage called "Moon"');
    expect(action('move_deal')({ stage: 'Won' })).toMatchObject({ dealId: next.id });
    expect(action('add_note')({ text: '{{nothing}}' })).toHaveProperty('noteId');
  });
});
