import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { fillFields } from '../channels/templates.js';
import { csvCell, parseCsv } from '../util/csv.js';
import type { ActionRegistry } from './actions.js';
import type { WorkflowDefinition } from './definition.js';
import { liveDefinitions } from './uses.js';
import { fillDeep, stepValues } from './values.js';

/**
 * Lookup tables: small tables the user keeps (postcode areas and who covers them, plans and
 * prices) that automation steps find rows in, and add or change rows of.
 */
export const MAX_TABLES = 50;
export const MAX_COLUMNS = 20;
export const MAX_TABLE_ROWS = 5000;

export interface LookupColumn {
  /** Used in tags and steps; it stays the same when the column is renamed. */
  key: string;
  label: string;
}
export interface LookupTable {
  id: string;
  name: string;
  columns: LookupColumn[];
  rows: number;
  updatedAt: string;
}
export interface LookupRow {
  id: string;
  values: Record<string, string>;
}

const label = z.string().trim().min(1).max(60);
const nameSchema = z.string().trim().min(1).max(100);
const columnsSchema = z
  .array(z.object({ key: z.string().optional(), label }).strict())
  .min(1)
  .max(MAX_COLUMNS);
const cellsSchema = z.record(z.string(), z.string().max(2000));

const SELECT = `SELECT t.id, t.name, t.columns, t.updated_at,
  (SELECT COUNT(*) FROM lookup_rows r WHERE r.table_id = t.id) AS n FROM lookup_tables t`;
interface Row {
  id: string;
  name: string;
  columns: string;
  updated_at: string;
  n: number;
}
const fromRow = (r: Row): LookupTable => ({
  id: r.id,
  name: r.name,
  columns: JSON.parse(r.columns) as LookupColumn[],
  rows: r.n,
  updatedAt: r.updated_at,
});

export function listLookupTables(ctx: Ctx): LookupTable[] {
  return (ctx.db.prepare(`${SELECT} ORDER BY t.name`).all() as Row[]).map(fromRow);
}

function findTable(ctx: Ctx, idOrName: string): LookupTable | null {
  const row = ctx.db
    .prepare(`${SELECT} WHERE t.id = ? OR t.name = ? ORDER BY t.id = ? DESC`)
    .get(idOrName, idOrName, idOrName) as Row | undefined;
  return row === undefined ? null : fromRow(row);
}

export function getLookupTable(ctx: Ctx, id: string): LookupTable {
  const table = findTable(ctx, id);
  if (table === null) throw notFound('Table', id);
  return table;
}

/** Names a step's result already uses, so a column can't hide them. */
const TAKEN_KEYS = ['action', 'found', 'error'];

/** Gives new columns a key made from their name ("Post code" becomes "post_code"). */
function withKeys(
  wanted: z.output<typeof columnsSchema>,
  existing: LookupColumn[] = [],
): LookupColumn[] {
  const known = new Set(existing.map((c) => c.key));
  const taken = new Set([...TAKEN_KEYS, ...known]);
  const labels = new Set<string>();
  return wanted.map((c) => {
    if (labels.has(c.label.toLowerCase())) {
      throw new SamError('VALIDATION', `There are two columns called “${c.label}”`);
    }
    labels.add(c.label.toLowerCase());
    if (c.key !== undefined && known.delete(c.key)) return { key: c.key, label: c.label };
    const base =
      c.label
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40) || 'column';
    let key = base;
    for (let n = 2; taken.has(key); n += 1) key = `${base}_${String(n)}`;
    taken.add(key);
    return { key, label: c.label };
  });
}

function assertNameFree(ctx: Ctx, name: string, selfId?: string): void {
  const other = ctx.db.prepare('SELECT id FROM lookup_tables WHERE name = ?').get(name) as
    { id: string } | undefined;
  if (other !== undefined && other.id !== selfId) {
    throw new SamError('CONFLICT', `A table called “${name}” already exists`);
  }
}

export function createLookupTable(
  ctx: Ctx,
  input: { name: string; columns: string[] },
): LookupTable {
  const name = parseInput(nameSchema, input.name, 'table name');
  const columns = withKeys(
    parseInput(
      columnsSchema,
      Array.isArray(input.columns) ? input.columns.map((c) => ({ label: c })) : input.columns,
      'columns',
    ),
  );
  assertNameFree(ctx, name);
  if (listLookupTables(ctx).length >= MAX_TABLES) {
    throw new SamError('CONFLICT', `There can be at most ${String(MAX_TABLES)} tables`);
  }
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      'INSERT INTO lookup_tables (id, name, columns, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, name, JSON.stringify(columns), at, at);
  return getLookupTable(ctx, id);
}

interface LookupUse {
  nodeId: string;
  column: string;
  set: string[];
}

/** The steps that use a table, including inside "Repeat for each item". */
function stepsUsing(table: LookupTable, def: WorkflowDefinition): LookupUse[] {
  return def.nodes.flatMap((node) => {
    if (node.type !== 'action') return [];
    const repeats = node.action === 'for_each';
    const action = repeats ? node.params?.action : node.action;
    if (action !== 'find_row' && action !== 'save_row') return [];
    const p = (repeats ? node.params?.params : node.params) as {
      table?: string;
      column?: string;
      set?: Record<string, unknown>;
    };
    if (p.table !== table.id && p.table?.toLowerCase() !== table.name.toLowerCase()) return [];
    return [{ nodeId: node.id, column: p.column ?? '', set: Object.keys(p.set ?? {}) }];
  });
}

/** The tables an automation's steps name, by id or name. */
export function tablesUsed(ctx: Ctx, def: WorkflowDefinition): LookupTable[] {
  return listLookupTables(ctx).filter((t) => stepsUsing(t, def).length > 0);
}

/** Renames a table, or changes its columns. A column an automation uses can't be taken out. */
export function updateLookupTable(
  ctx: Ctx,
  id: string,
  patch: { name?: string; columns?: { key?: string; label: string }[] },
): LookupTable {
  const table = getLookupTable(ctx, id);
  const name =
    patch.name === undefined ? table.name : parseInput(nameSchema, patch.name, 'table name');
  assertNameFree(ctx, name, table.id);
  const columns =
    patch.columns === undefined
      ? table.columns
      : withKeys(parseInput(columnsSchema, patch.columns, 'columns'), table.columns);
  const gone = table.columns.filter((c) => !columns.some((x) => x.key === c.key));
  for (const wf of liveDefinitions(ctx)) {
    const steps = stepsUsing(table, wf.definition);
    if (steps.length === 0) continue;
    const text = JSON.stringify(wf.definition);
    const used = gone.find((c) =>
      steps.some(
        (s) =>
          s.column === c.key ||
          s.set.includes(c.key) ||
          new RegExp(`\\{\\{\\s*steps\\.${s.nodeId}\\.${c.key}[\\s|}]`).test(text),
      ),
    );
    if (used !== undefined) {
      throw new SamError(
        'CONFLICT',
        `The column “${used.label}” is still used in the automation “${wf.name}”`,
      );
    }
    if (name !== table.name && !text.includes(table.id)) {
      throw new SamError(
        'CONFLICT',
        `The automation “${wf.name}” finds this table by its name. Choose the table in its step again, then rename it.`,
      );
    }
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE lookup_tables SET name = ?, columns = ?, updated_at = ? WHERE id = ?')
      .run(name, JSON.stringify(columns), timestamp(ctx), table.id);
    for (const c of gone) {
      ctx.db
        .prepare('UPDATE lookup_rows SET vals = json_remove(vals, ?) WHERE table_id = ?')
        .run(`$.${c.key}`, table.id);
    }
  })();
  return getLookupTable(ctx, table.id);
}

export function deleteLookupTable(ctx: Ctx, id: string): void {
  const table = getLookupTable(ctx, id);
  const uses = [
    ...new Set(
      liveDefinitions(ctx)
        .filter((w) => stepsUsing(table, w.definition).length > 0)
        .map((w) => `the automation “${w.name}”`),
    ),
  ];
  if (uses.length > 0) {
    throw new SamError(
      'CONFLICT',
      `“${table.name}” is still used in ${uses.join(', ')}. Take it out there first.`,
      { details: { uses } },
    );
  }
  ctx.db.prepare('DELETE FROM lookup_tables WHERE id = ?').run(table.id);
}

const toRow = (r: { id: string; vals: string }): LookupRow => ({
  id: r.id,
  values: JSON.parse(r.vals) as Record<string, string>,
});

function* allRows(ctx: Ctx, tableId: string): Generator<LookupRow> {
  const rows = ctx.db
    .prepare('SELECT id, vals FROM lookup_rows WHERE table_id = ? ORDER BY id')
    .all(tableId) as { id: string; vals: string }[];
  for (const r of rows) yield toRow(r);
}

const same = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

/** A page of rows, oldest first; `search` looks in every cell. */
export function listLookupRows(
  ctx: Ctx,
  tableId: string,
  options: { search?: string; offset?: number; limit?: number } = {},
): { items: LookupRow[]; total: number } {
  const table = getLookupTable(ctx, tableId);
  const want = same(options.search ?? '');
  const found = [...allRows(ctx, table.id)].filter(
    (r) => want === '' || Object.values(r.values).some((v) => same(v).includes(want)),
  );
  const from = Math.max(0, options.offset ?? 0);
  return {
    items: found.slice(from, from + Math.min(Math.max(options.limit ?? 50, 1), 200)),
    total: found.length,
  };
}

/** Checks cells against the table's columns; empty ones are left out. */
function cleanCells(table: LookupTable, input: unknown): Record<string, string> {
  const cells = parseInput(cellsSchema, input, 'row');
  const unknown = Object.keys(cells).find((k) => !table.columns.some((c) => c.key === k));
  if (unknown !== undefined) {
    throw new SamError('VALIDATION', `“${table.name}” has no column “${unknown}”`);
  }
  return Object.fromEntries(
    Object.entries(cells)
      .map(([k, v]) => [k, v.trim()])
      .filter(([, v]) => v !== ''),
  ) as Record<string, string>;
}

function insertRow(
  ctx: Ctx,
  table: LookupTable,
  values: Record<string, string>,
  most = MAX_TABLE_ROWS,
): LookupRow {
  if (table.rows >= most) {
    throw new SamError(
      'CONFLICT',
      `“${table.name}” is full: ${most < MAX_TABLE_ROWS ? 'it may hold' : 'a table holds'} at most ${String(most)} rows`,
    );
  }
  if (Object.keys(values).length === 0) throw new SamError('VALIDATION', 'The row is empty');
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO lookup_rows (id, table_id, vals, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, table.id, JSON.stringify(values), timestamp(ctx));
  return { id, values };
}

function writeRow(ctx: Ctx, id: string, values: Record<string, string>): LookupRow {
  if (Object.keys(values).length === 0) throw new SamError('VALIDATION', 'The row is empty');
  ctx.db
    .prepare('UPDATE lookup_rows SET vals = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(values), timestamp(ctx), id);
  return { id, values };
}

function assertRow(ctx: Ctx, tableId: string, rowId: string): void {
  const row = ctx.db
    .prepare('SELECT 1 FROM lookup_rows WHERE id = ? AND table_id = ?')
    .get(rowId, tableId);
  if (row === undefined) throw notFound('Row', rowId);
}

/** Adds a row, or replaces the cells of the row `id`. */
export function saveLookupRow(
  ctx: Ctx,
  tableId: string,
  values: Record<string, string>,
  id?: string,
): LookupRow {
  const table = getLookupTable(ctx, tableId);
  const cells = cleanCells(table, values);
  if (id === undefined) return insertRow(ctx, table, cells);
  assertRow(ctx, table.id, id);
  return writeRow(ctx, id, cells);
}

export function deleteLookupRow(ctx: Ctx, tableId: string, id: string): void {
  assertRow(ctx, tableId, id);
  ctx.db.prepare('DELETE FROM lookup_rows WHERE id = ?').run(id);
}

/** Exported cells that would act as a formula get a ' in front; it is taken off again here. */
const plainCell = (text: string) => text.replace(/^'(?=[=+\-@\t\r])/, '');

/** A new table from a CSV file; the first line holds the column names. */
export function createLookupTableFromCsv(ctx: Ctx, name: string, csv: string): LookupTable {
  return ctx.db.transaction(() => {
    const [header = []] = parseCsv(csv);
    const table = createLookupTable(ctx, { name, columns: header.map(plainCell) });
    importLookupRows(ctx, table.id, csv);
    return getLookupTable(ctx, table.id);
  })();
}

/** Adds the rows of a CSV file (or swaps all rows for them). Nothing changes if any is wrong. */
export function importLookupRows(
  ctx: Ctx,
  tableId: string,
  csv: string,
  options: { replace?: boolean } = {},
): { added: number } {
  const table = getLookupTable(ctx, tableId);
  const [header = [], ...lines] = parseCsv(csv);
  const keys = header.map((h) => {
    const want = same(plainCell(h));
    return table.columns.find((c) => same(c.label) === want || c.key === want)?.key;
  });
  const unknown = header.filter((_h, i) => keys[i] === undefined);
  if (header.length === 0 || unknown.length > 0) {
    throw new SamError(
      'VALIDATION',
      `The first line must hold column names of “${table.name}” (${table.columns.map((c) => c.label).join(', ')})${
        unknown.length === 0 ? '' : `; it has no ${unknown.map((u) => `“${u}”`).join(', ')}`
      }`,
    );
  }
  return ctx.db.transaction(() => {
    if (options.replace === true) {
      ctx.db.prepare('DELETE FROM lookup_rows WHERE table_id = ?').run(table.id);
    }
    let count = options.replace === true ? 0 : table.rows;
    let added = 0;
    for (const [n, line] of lines.entries()) {
      if (line.length > keys.length) {
        throw new SamError(
          'VALIDATION',
          `Line ${String(n + 2)} has more cells than the first line`,
        );
      }
      const cells = cleanCells(
        table,
        Object.fromEntries(line.map((v, i) => [keys[i] ?? '', plainCell(v)])),
      );
      if (Object.keys(cells).length === 0) continue;
      insertRow(ctx, { ...table, rows: count }, cells);
      count += 1;
      added += 1;
    }
    return { added };
  })();
}

export function exportLookupTable(ctx: Ctx, tableId: string): { filename: string; csv: string } {
  const table = getLookupTable(ctx, tableId);
  const lines = [
    table.columns.map((c) => csvCell(c.label)),
    ...[...allRows(ctx, table.id)].map((r) => table.columns.map((c) => csvCell(r.values[c.key]))),
  ];
  return {
    filename: `${table.name.replace(/[^\p{L}\p{N}]+/gu, '-')}.csv`,
    csv: lines.map((l) => `${l.join(',')}\r\n`).join(''),
  };
}

/** Rows holding any of these texts as a whole cell, e.g. a person's email address. */
export function lookupRowsAbout(ctx: Ctx, texts: string[]): (LookupRow & { table: string })[] {
  const wanted = new Set(texts.map(same));
  return listLookupTables(ctx).flatMap((t) =>
    [...allRows(ctx, t.id)]
      .filter((r) => Object.values(r.values).some((v) => wanted.has(same(v))))
      .map((r) => ({ ...r, table: t.name })),
  );
}

// ---- The automation steps ----

/** The first row whose cell is `value`, not minding capitals or extra spaces. */
// shortcut: reads the table row by row, fine at 5,000 rows; index the cells if the limit grows.
function matchRow(ctx: Ctx, table: LookupTable, column: string, value: string): LookupRow | null {
  const want = same(value);
  if (want === '') return null;
  for (const row of allRows(ctx, table.id)) {
    if (same(row.values[column] ?? '') === want) return row;
  }
  return null;
}

const where = {
  table: z.string().trim().min(1).max(100),
  column: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(500),
};

/** What is wrong with the table or columns a step names, or null. */
function tableProblem(
  ctx: Ctx,
  p: { table: string; column: string; set?: Record<string, string> | undefined },
): string | null {
  const table = findTable(ctx, p.table);
  if (table === null) return `there is no table called “${p.table}”`;
  const bad = [p.column, ...Object.keys(p.set ?? {})].find(
    (k) => !table.columns.some((c) => c.key === k),
  );
  if (bad !== undefined) return `the table “${table.name}” has no column “${bad}”`;
  // Changing it would make a retry miss the row and add another.
  return p.set !== undefined && p.column in p.set
    ? 'the column the row is found by can’t also be changed'
    : null;
}

/** The table a step names, or an error saying what is missing. */
function stepTable(ctx: Ctx, p: Parameters<typeof tableProblem>[1]): LookupTable {
  const problem = tableProblem(ctx, p);
  if (problem !== null) throw new SamError('VALIDATION', `Can't use the table: ${problem}`);
  return getLookupTable(ctx, p.table);
}

/**
 * Finds the row whose `column` is `value` and changes its other cells, or adds it when there is
 * none, up to `most` rows.
 */
export function upsertLookupRow(
  ctx: Ctx,
  table: LookupTable,
  p: { column: string; value: string; set: Record<string, string> },
  most?: number,
): { added: boolean } {
  stepTable(ctx, { ...p, table: table.id });
  const row = matchRow(ctx, table, p.column, p.value);
  // Whichever row it is, a retry finds it again by its value, so nothing is added twice.
  const cells = cleanCells(table, { [p.column]: p.value, ...row?.values, ...p.set });
  if (row === null) insertRow(ctx, table, cells, most);
  else writeRow(ctx, row.id, cells);
  return { added: row === null };
}

export function registerLookupSteps(registry: ActionRegistry): ActionRegistry {
  return registry
    .register({
      name: 'find_row',
      label: 'Look up in a table',
      description:
        'Find the row of one of your tables where a column has a value, e.g. the area {{custom.postcode}}. Later steps use its cells as {{steps.<id>.<column>}}. {{steps.<id>.found}} is "yes" or "no", so "Choose a path" can deal with no match; the cells are empty then.',
      params: z.object(where).strict(),
      check: tableProblem,
      run: (ac, p) => {
        const table = stepTable(ac.ctx, p);
        const row = matchRow(ac.ctx, table, p.column, fillFields(p.value, stepValues(ac)));
        return {
          ...Object.fromEntries(table.columns.map((c) => [c.key, row?.values[c.key] ?? ''])),
          found: row === null ? 'no' : 'yes',
        };
      },
    })
    .register({
      name: 'save_row',
      label: 'Add or change a table row',
      description:
        'Find the row of one of your tables where a column has a value and change its other cells, or add a new row when there is none. {{steps.<id>.added}} is "yes" for a new row.',
      params: z
        .object({ ...where, set: z.record(z.string(), z.string().max(2000)).optional() })
        .strict(),
      check: tableProblem,
      run: (ac, p) => {
        const table = stepTable(ac.ctx, p);
        const values = stepValues(ac);
        const key = fillFields(p.value, values).trim();
        if (key === '') {
          throw new SamError('VALIDATION', 'The value to find the row by is empty');
        }
        const set = fillDeep(p.set ?? {}, values) as Record<string, string>;
        const { added } = upsertLookupRow(ac.ctx, table, { column: p.column, value: key, set });
        return { added: added ? 'yes' : 'no' };
      },
    });
}
