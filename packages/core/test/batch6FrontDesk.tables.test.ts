import { beforeEach, describe, expect, it } from 'vitest';
import {
  addAgentTable,
  agentTables,
  builtInActions,
  createLookupTable,
  deleteAgent,
  deleteLookupTable,
  getAgentRun,
  listLookupRows,
  listLookupTables,
  MOST_AGENT_ROWS,
  saveAgent,
  saveLookupRow,
  setAgentTableLimit,
  startAgent,
} from '../src/index.js';
import { scripted } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let id: string;
beforeEach(() => {
  ctx = makeCtx();
  id = saveAgent(ctx, { name: 'Buyer', goal: 'Keep track of what suppliers answer.' }).id;
});
const add = (more = {}) =>
  addAgentTable(ctx, id, { name: 'Suppliers', columns: ['Name', 'Answer'], rowLimit: 2, ...more });
const run = async (...replies: Parameters<typeof scripted>) => {
  const ai = scripted(...replies);
  const started = startAgent(
    ctx,
    { model: ai.model, registry: builtInActions() },
    { agentId: id, by: 'person', byName: 'Sam' },
  );
  await started.finished;
  return { ai, steps: getAgentRun(ctx, started.run.id).steps };
};
const save = (value: string, set = {}): [string, unknown] => [
  'save_my_row',
  { table: 'suppliers', column: 'name', value, set },
];

describe('tables an agent keeps', () => {
  it('fills, changes and reads its own table, up to the limit', async () => {
    const table = add();
    createLookupTable(ctx, { name: 'Prices', columns: ['Plan'] });
    const { ai, steps } = await run(
      save('Rose Bros', { answer: 'yes' }),
      save('rose bros', { answer: 'no' }),
      save('Petal Co'),
      save('Third'),
      ['save_my_row', { table: 'Prices', column: 'plan', value: 'x' }],
      ['save_my_row', { table: 'Suppliers', column: 'price', value: 'x' }],
      ['read_my_table', { table: 'Suppliers', search: 'rose' }],
      'Done.',
    );
    expect(listLookupRows(ctx, table.id).items.map((r) => r.values)).toEqual([
      { name: 'Rose Bros', answer: 'no' },
      { name: 'Petal Co' },
    ]);
    expect(steps.map((s) => s.text)).toEqual([
      'Added “Rose Bros” in its table “Suppliers”',
      'Changed “rose bros” in its table “Suppliers”',
      'Added “Petal Co” in its table “Suppliers”',
      expect.stringContaining('“Suppliers” is full: it may hold at most 2 rows'),
      expect.stringContaining('You only have these tables: Suppliers'),
      expect.stringContaining('has no column “price”'),
      'Looked up its own tables',
    ]);
    const read = ai.seen.at(-1)?.messages.at(-1)?.content ?? '';
    expect(read).toContain('<data>');
    expect(read).toContain('Rose Bros');
    expect(read).not.toContain('Petal');
  });

  it('offers nothing to an agent without tables', async () => {
    const { ai } = await run('Done.');
    expect(ai.seen[0]?.tools.some((t) => t.name.includes('_my_'))).toBe(false);
  });

  it('has limits people set', () => {
    const table = add();
    expect(() => add({ name: 'Big', rowLimit: MOST_AGENT_ROWS + 1 })).toThrow();
    expect(() => add()).toThrow('already exists');
    expect(() => addAgentTable(ctx, 'nobody', { name: 'X', columns: ['A'], rowLimit: 1 })).toThrow(
      'AI agent',
    );
    for (let i = 0; i < 4; i++) add({ name: `T${String(i)}` });
    expect(() => add({ name: 'One more' })).toThrow('at most 5 tables');
    setAgentTableLimit(ctx, table.id, 9);
    expect(agentTables(ctx, id).find((t) => t.id === table.id)?.rowLimit).toBe(9);
    expect(() => {
      setAgentTableLimit(ctx, 'nope', 9);
    }).toThrow('Table');
    // People may add more themselves, and delete the table like any other.
    saveLookupRow(ctx, table.id, { name: 'By hand' });
    deleteLookupTable(ctx, table.id);
    expect(agentTables(ctx, id)).toHaveLength(4);
  });

  it('leaves the tables when the agent goes, unless asked', () => {
    add();
    deleteAgent(ctx, id);
    expect(listLookupTables(ctx).map((t) => t.name)).toEqual(['Suppliers']);
    id = saveAgent(ctx, { name: 'Next', goal: 'Keep track of something else.' }).id;
    add({ name: 'Other' });
    deleteAgent(ctx, id, { tables: true });
    expect(listLookupTables(ctx).map((t) => t.name)).toEqual(['Suppliers']);
  });
});
