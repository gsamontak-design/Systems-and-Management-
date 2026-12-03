import { describe, expect, it } from 'vitest';
import { seedEvalWorkspace } from '../src/ai/evals.js';
import { recipeToWorkflow } from '../src/ai/recipes.js';
import { aiTools, checkToolArgs, type PreparedWrite } from '../src/ai/tools.js';
import { defineObject, listRecords } from '../src/crm/customObjects.js';
import { isSamError } from '../src/errors.js';
import { recordEvent } from '../src/events/events.js';
import { addStarterScoreRules, recomputeScores } from '../src/insights/scoring.js';
import { builtInActions } from '../src/workflows/actions.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const ids = seedEvalWorkspace(ctx);
  const tools = aiTools();
  const run = (name: string, args: unknown) => {
    const t = tools.find((x) => x.name === name);
    if (t === undefined) throw new Error(`no tool ${name}`);
    return t.run(ctx, t.params.parse(args));
  };
  return { ctx, ids, run };
}

function code(fn: () => unknown): string {
  try {
    fn();
    return 'NONE';
  } catch (e) {
    return isSamError(e) ? e.code : 'OTHER';
  }
}

describe('AI tools for numbers, leads, forecasts and custom records', () => {
  it('answers questions about the business', () => {
    const { ctx, ids, run } = setup();
    const o = run('business_numbers', {}) as { period: string; numbers: string[] };
    expect(o.period).toBe('last 30 days');
    expect(o.numbers).toContain('New contacts: 5');
    expect(o.numbers).toContain('Average first reply: none yet');
    expect(o.numbers).toContain('Monthly recurring revenue: £40.00');
    expect(run('business_numbers', { count: 'contacts', by: 'lifecycleStage' })).toEqual({
      report: 'Number of contacts by lifecycleStage',
      period: 'all time',
      total: '5',
      rows: ['lead: 2', 'subscriber: 2', 'opportunity: 1'],
    });
    expect(run('business_numbers', { count: 'tickets', period: 'today' })).toMatchObject({
      total: '1',
      rows: [],
    });
    expect(code(() => run('business_numbers', { count: 'deals', by: 'colour' }))).toBe(
      'VALIDATION',
    );
    ctx.advance(3_600_000);
    recordEvent(ctx, { type: 'form.submitted', contactId: ids.ann ?? '' });
    expect(
      (run('business_numbers', { period: 'today' }) as { numbers: string[] }).numbers,
    ).toContain('Form sign-ups: 1');

    expect(run('sales_forecast', { months: 1 })).toEqual({
      months: [
        '2026-12: £40.00 expected (£40.00 subscriptions, £0.00 won, £0.00 likely from 0 open deals)',
      ],
      overdueDeals: '0 open deals are past their close date (£0.00)',
      total: '£40.00',
    });
    expect(run('sales_forecast', {})).toMatchObject({ total: '£120.00' });

    recordEvent(ctx, {
      type: 'form.submitted',
      contactId: ids.bo ?? '',
      properties: { utm: { source: 'instagram', campaign: 'june' } },
    });
    expect(run('marketing_results', { period: 'this_year', model: 'last' })).toMatchObject({
      period: 'this year',
      credit: 'last touch',
      rows: expect.arrayContaining(['instagram / june: £0.00, 1 new leads']) as unknown,
    });
    expect(run('marketing_results', {})).toMatchObject({ credit: 'first touch' });
  });

  it('lists the hottest leads and why', () => {
    const { ctx, ids, run } = setup();
    expect(run('hot_leads', {})).toEqual({
      leads: [],
      note: 'No lead has a score yet. To list the leads, use find_contacts {"stage": "lead"}.',
    });
    addStarterScoreRules(ctx);
    recordEvent(ctx, { type: 'form.submitted', contactId: ids.ann ?? '' });
    recordEvent(ctx, { type: 'email.clicked', contactId: ids.ann ?? '' });
    recomputeScores(ctx);
    expect((run('hot_leads', { limit: 1 }) as unknown[])[0]).toEqual({
      contact: 'Ann Lee (ann@lee.example)',
      score: 30,
      why: ['Filled in a form +20', 'Clicked an email +5', 'Has a phone number +5'],
    });
  });

  it('finds and adds custom records, and automations can start from them', () => {
    const { ctx, run } = setup();
    expect(run('find_records', {})).toEqual({ kinds: [] });
    defineObject(ctx, {
      key: 'pet',
      label: 'Pet',
      fields: [
        { key: 'species', label: 'Species', type: 'select', options: ['cat', 'dog'] },
        { key: 'age', label: 'Age', type: 'number' },
      ],
    });
    expect(run('find_records', {})).toEqual({
      kinds: [{ kind: 'pet', name: 'Pets', fields: ['species', 'age'] }],
    });
    const plan = run('create_record', {
      kind: 'pets',
      name: 'Tom',
      contact: 'Ann Lee',
      details: { species: 'cat', age: 3 },
    }) as PreparedWrite;
    expect(plan.summary).toBe('Add pet “Tom” for Ann Lee (species cat, age 3)');
    expect(listRecords(ctx, 'pet').items).toEqual([]); // nothing happens before OK
    plan.apply(ctx);
    expect((run('create_record', { kind: 'Pet', name: 'Rex' }) as PreparedWrite).summary).toBe(
      'Add pet “Rex”',
    );
    expect(
      code(() => run('create_record', { kind: 'pet', name: 'X', details: { species: 'fish' } })),
    ).toBe('VALIDATION');
    expect(code(() => run('create_record', { kind: 'unicorn', name: 'X' }))).toBe('NOT_FOUND');
    expect(run('find_records', { contact: 'Ann Lee' })).toEqual([
      { kind: 'pet', name: 'Tom', species: 'cat', age: 3 },
    ]);
    expect(run('find_records', { kind: 'pet', search: 'to', contact: 'ann@lee.example' })).toEqual([
      { kind: 'pet', name: 'Tom', species: 'cat', age: 3 },
    ]);
    expect(run('find_records', { kind: 'pet', search: 'rex' })).toEqual([]);

    const registry = builtInActions();
    const def = recipeToWorkflow(
      ctx,
      {
        name: 'New pet',
        startWhen: 'custom.pet.created',
        steps: [{ do: 'create_task', with: { title: 'Send the pet welcome pack' } }],
        stopWhen: ['contact.score_changed'],
      },
      registry,
    );
    expect(def.trigger).toEqual({ type: 'event', eventType: 'custom.pet.created' });
    expect(
      code(() =>
        recipeToWorkflow(
          ctx,
          { name: 'Bad', startWhen: 'custom.dragon.created', steps: [], stopWhen: [] },
          registry,
        ),
      ),
    ).toBe('VALIDATION');
  });

  it('shows notes, records and who sent tickets, and ignores placeholder arguments', () => {
    const { ctx, run } = setup();
    const contact = run('get_contact', { contact: 'Ann Lee' }) as {
      notes: string[];
      records: unknown[];
    };
    expect(contact.notes.join(' ')).toContain('white roses');
    expect(contact.records).toEqual([]);
    expect(run('list_tickets', {})).toMatchObject({
      tickets: [{ from: 'Bo Chen (bo@chen.example)' }],
    });
    const tool = aiTools().find((t) => t.name === 'list_tasks');
    if (tool === undefined) throw new Error('no list_tasks');
    expect(checkToolArgs(tool, { contact: 'None', status: ' ' })).toEqual({});
    expect(checkToolArgs(tool, { contact: 'Ann', overdue: true })).toEqual({
      contact: 'Ann',
      overdue: true,
    });
    expect(code(() => checkToolArgs(tool, ['x']))).toBe('VALIDATION');
    expect(ctx.db.prepare('SELECT 1').get()).toBeDefined();
  });
});
