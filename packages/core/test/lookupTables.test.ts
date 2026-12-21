import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact, enrollmentSteps } from '../src/workflows/engine.js';
import {
  createLookupTable,
  createLookupTableFromCsv,
  deleteLookupRow,
  deleteLookupTable,
  exportLookupTable,
  getLookupTable,
  importLookupRows,
  listLookupRows,
  listLookupTables,
  MAX_TABLE_ROWS,
  MAX_TABLES,
  saveLookupRow,
  updateLookupTable,
} from '../src/workflows/lookupTables.js';
import { exportWorkflow, importWorkflow } from '../src/workflows/share.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

const registry = builtInActions();
const step = (id: string, action: string, params: unknown, next: string | null = null) => ({
  id,
  type: 'action',
  action,
  params,
  next,
});
const manual = (...nodes: { id: string; next: string | null }[]) => ({
  trigger: { type: 'manual' },
  entry: nodes[0]?.id,
  nodes,
});
const areas = (ctx: TestCtx) =>
  createLookupTableFromCsv(
    ctx,
    'Areas',
    'Post code,Who,Found\nAB1,Mia,a\n"AB2, north",Leo,b\n,,\n',
  );

/** Runs an automation for a new person and gives the result of each step by id. */
async function run(ctx: TestCtx, definition: unknown, firstName = 'AB1') {
  const c = createContact(ctx, { firstName });
  const wf = createWorkflow(ctx, registry, { name: ctx.newId(), definition });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  const e = enrollContact(ctx, wf.id, c.id);
  await drain(ctx, registry);
  const steps = enrollmentSteps(ctx, e.id);
  return Object.fromEntries(steps.map((s) => [s.nodeId, s])) as Record<
    string,
    (typeof steps)[number]
  >;
}

describe('lookup tables', () => {
  it('makes a table from a CSV file and gives it back', () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    // "found" is already used by the step's own result.
    expect(t.columns.map((c) => c.key)).toEqual(['post_code', 'who', 'found_2']);
    expect(t.rows).toBe(2);
    saveLookupRow(ctx, t.id, { who: '=SUM(1)' });
    const { csv, filename } = exportLookupTable(ctx, t.id);
    expect(filename).toBe('Areas.csv');
    expect(csv).toContain('"AB2, north",Leo,b\r\n');
    expect(csv).toContain("'=SUM(1)");
    expect(importLookupRows(ctx, t.id, csv, { replace: true })).toEqual({ added: 3 });
    expect(listLookupRows(ctx, t.id, { search: '=sum' }).items[0]?.values).toEqual({
      who: '=SUM(1)',
    });
    expect(importLookupRows(ctx, t.id, 'who\nZoe')).toEqual({ added: 1 });
    expect(listLookupRows(ctx, t.id, { offset: 3, limit: 1 })).toMatchObject({
      total: 4,
      items: [{ values: { who: 'Zoe' } }],
    });
  });

  it('refuses files that do not fit, changing nothing', () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    const bring = (csv: string) => () => importLookupRows(ctx, t.id, csv, { replace: true });
    expect(bring('Who,Age\nMia,3')).toThrow('it has no “Age”');
    expect(bring('')).toThrow('The first line must hold column names');
    expect(bring('Who\nMia,3')).toThrow('Line 2 has more cells');
    expect(bring(`Who\n${'x\n'.repeat(MAX_TABLE_ROWS + 1)}`)).toThrow('is full');
    expect(getLookupTable(ctx, t.id).rows).toBe(2);
    expect(() => createLookupTableFromCsv(ctx, 'Two', 'A,a\n1,2')).toThrow('two columns');
    expect(listLookupTables(ctx)).toHaveLength(1);
  });

  it('adds, changes and deletes rows and tables', () => {
    const ctx = makeCtx();
    const t = createLookupTable(ctx, { name: 'Plans', columns: ['Plan', 'Plan!', '价格'] });
    expect(t.columns.map((c) => c.key)).toEqual(['plan', 'plan_2', 'column']);
    const row = saveLookupRow(ctx, t.id, { plan: ' Gold ', plan_2: '' });
    expect(row.values).toEqual({ plan: 'Gold' });
    expect(saveLookupRow(ctx, t.id, { plan: 'Silver' }, row.id).values).toEqual({ plan: 'Silver' });
    expect(() => saveLookupRow(ctx, t.id, {})).toThrow('empty');
    expect(() => saveLookupRow(ctx, t.id, {}, row.id)).toThrow('empty');
    expect(() => saveLookupRow(ctx, t.id, { nope: '1' })).toThrow('no column “nope”');
    expect(() => saveLookupRow(ctx, t.id, { plan: '1' }, 'nope')).toThrow('Row');
    expect(() => createLookupTable(ctx, { name: 'plans', columns: ['A'] })).toThrow('already');
    expect(() => createLookupTable(ctx, { name: 'X', columns: 'A' as never })).toThrow('columns');
    const changed = updateLookupTable(ctx, t.id, {
      name: 'Prices',
      columns: [{ key: 'plan_2', label: 'Plan' }, { label: 'New' }],
    });
    expect(changed).toMatchObject({ name: 'Prices', columns: [{ key: 'plan_2' }, { key: 'new' }] });
    expect(listLookupRows(ctx, t.id).items[0]?.values).toEqual({});
    deleteLookupRow(ctx, t.id, row.id);
    expect(getLookupTable(ctx, t.id).rows).toBe(0);
    deleteLookupTable(ctx, t.id);
    expect(() => getLookupTable(ctx, t.id)).toThrow('Table');
    for (let i = 0; i < MAX_TABLES; i += 1) {
      createLookupTable(ctx, { name: `T${String(i)}`, columns: ['A'] });
    }
    expect(() => createLookupTable(ctx, { name: 'One more', columns: ['A'] })).toThrow('at most');
  });
});

describe('table steps', () => {
  it('finds a row and uses its cells in later steps', async () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    const find = (value: string) =>
      step('f', 'find_row', { table: t.id, column: 'post_code', value }, 'n');
    const note = step('n', 'add_note', { text: 'Ask {{steps.f.who | nobody}}' });
    const hit = await run(ctx, manual(find(' {{firstName}} '), note), 'ab1');
    expect(hit.f?.detail).toMatchObject({ found: 'yes', who: 'Mia', post_code: 'AB1' });
    const miss = await run(ctx, manual(find('{{firstName}}'), note), 'ZZ9');
    expect(miss.f).toMatchObject({ outcome: 'done', detail: { found: 'no', who: '' } });
    expect(miss.n?.outcome).toBe('done');
    // Nothing to look for is no match, not the first row with an empty cell.
    const blank = await run(ctx, manual({ ...find('{{lastName}}'), next: null }));
    expect(blank.f?.detail).toMatchObject({ found: 'no' });
  });

  it('changes the matching row, or adds one', async () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    const save = (value: string, set?: unknown) =>
      manual(step('s', 'save_row', { table: 'areas', column: 'post_code', value, set }));
    const by = { who: 'By {{firstName}}' };
    expect((await run(ctx, save('ab1', by), 'Ann')).s?.detail).toMatchObject({ added: 'no' });
    expect((await run(ctx, save('AB9', by), 'Ann')).s?.detail).toMatchObject({ added: 'yes' });
    expect((await run(ctx, save('AB9'))).s?.detail).toMatchObject({ added: 'no' });
    expect(listLookupRows(ctx, t.id).items.map((r) => r.values.who)).toEqual([
      'By Ann',
      'Leo',
      'By Ann',
    ]);
  });

  it('says what is missing when an automation is saved', () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    const save = (action: string, params: unknown) => () =>
      createWorkflow(ctx, registry, { name: 'X', definition: manual(step('a', action, params)) });
    expect(save('find_row', { table: 'Zones', column: 'who', value: '1' })).toThrow(
      'there is no table called “Zones”',
    );
    expect(save('find_row', { table: t.id, column: 'zip', value: '1' })).toThrow('no column “zip”');
    expect(save('save_row', { table: t.id, column: 'who', value: '1', set: { who: '2' } })).toThrow(
      'can’t also be changed',
    );
    expect(
      save('for_each', {
        list: 'a',
        action: 'save_row',
        params: { table: t.id, column: 'who', value: '{{item}}', set: { age: '2' } },
      }),
    ).toThrow('no column “age”');
  });

  it('keeps tables and columns that automations use', () => {
    const ctx = makeCtx();
    const t = areas(ctx);
    createWorkflow(ctx, registry, {
      name: 'Route',
      definition: manual(
        step('f', 'find_row', { table: t.id, column: 'post_code', value: 'x' }, 'n'),
        step('n', 'add_note', { text: '{{steps.f.who}}' }),
      ),
    });
    const keep = (...keys: string[]) => ({
      columns: t.columns.filter((c) => keys.includes(c.key)),
    });
    expect(() => updateLookupTable(ctx, t.id, keep('post_code'))).toThrow('“Who” is still used');
    expect(() => updateLookupTable(ctx, t.id, keep('who'))).toThrow('“Post code” is still used');
    expect(updateLookupTable(ctx, t.id, keep('post_code', 'who')).columns).toHaveLength(2);
    expect(updateLookupTable(ctx, t.id, { name: 'Zones' }).name).toBe('Zones');
    expect(() => {
      deleteLookupTable(ctx, t.id);
    }).toThrow('the automation “Route”');
    createWorkflow(ctx, registry, {
      name: 'By name',
      definition: manual(step('f', 'find_row', { table: 'zones', column: 'who', value: 'x' })),
    });
    expect(() => updateLookupTable(ctx, t.id, { name: 'Other' })).toThrow('by its name');
  });

  it('travels in an automation file only to a place that has the table', () => {
    const from = makeCtx();
    const t = areas(from);
    const wf = createWorkflow(from, registry, {
      name: 'Route',
      definition: manual(step('f', 'find_row', { table: t.id, column: 'who', value: 'x' })),
    });
    const file = JSON.stringify(exportWorkflow(from, registry, wf.id));
    const to = makeCtx();
    to.advance(5000);
    expect(() => importWorkflow(to, registry, file)).toThrow('there is no table called “Areas”');
    const mine = areas(to);
    const made = importWorkflow(to, registry, file).workflow;
    expect(JSON.stringify(made.definition)).toContain(mine.id);
  });

  it('forgets rows about a person who is erased', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { firstName: 'Ann', email: 'ann@x.io' });
    const t = createLookupTable(ctx, { name: 'Seats', columns: ['Email', 'Seat'] });
    saveLookupRow(ctx, t.id, { email: 'Ann@x.io', seat: '4' });
    saveLookupRow(ctx, t.id, { email: 'bo@x.io', seat: '5' });
    expect(exportContactData(ctx, c.id).tableRows).toMatchObject([
      { table: 'Seats', values: { seat: '4' } },
    ]);
    eraseContact(ctx, c.id, erasureConfirmation(c));
    expect(listLookupRows(ctx, t.id).items.map((r) => r.values.seat)).toEqual(['5']);
  });
});
