import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import {
  createLookupTable,
  getLookupTable,
  listLookupRows,
  upsertLookupRow,
  type LookupTable,
} from '../workflows/lookupTables.js';
import type { ExtraTool, LoopStep, Seen } from './agentLoop.js';
import { asData } from './assistant.js';

/**
 * Tables an agent keeps for itself, such as which suppliers it asked and what they said. They are
 * ordinary lookup tables a person made for it: people see and change them on the Tables page, and
 * the agent can touch no other table. It never makes or deletes a table, or deletes a row.
 */
export const MOST_AGENT_TABLES = 5;
export const MOST_AGENT_ROWS = 500;

export interface AgentTable extends LookupTable {
  /** The agent adds no more rows once there are this many. */
  rowLimit: number;
}

const rowLimit = z.number().int().min(1).max(MOST_AGENT_ROWS);

export function agentTables(ctx: Ctx, agentId: string): AgentTable[] {
  const rows = ctx.db
    .prepare(
      `SELECT a.table_id AS id, a.row_limit AS rowLimit FROM agent_tables a
       JOIN lookup_tables t ON t.id = a.table_id WHERE a.agent_id = ? ORDER BY t.name`,
    )
    .all(agentId) as { id: string; rowLimit: number }[];
  return rows.map((r) => ({ ...getLookupTable(ctx, r.id), rowLimit: r.rowLimit }));
}

/** Makes a new, empty table for an agent. */
export function addAgentTable(
  ctx: Ctx,
  agentId: string,
  input: { name: string; columns: string[]; rowLimit: number },
): AgentTable {
  const most = parseInput(rowLimit, input.rowLimit, 'most rows');
  if (ctx.db.prepare('SELECT 1 FROM ai_agents WHERE id = ?').get(agentId) === undefined) {
    throw notFound('AI agent', agentId);
  }
  if (agentTables(ctx, agentId).length >= MOST_AGENT_TABLES) {
    throw new SamError(
      'CONFLICT',
      `An agent keeps at most ${String(MOST_AGENT_TABLES)} tables. Delete one first.`,
    );
  }
  return ctx.db.transaction(() => {
    const table = createLookupTable(ctx, { name: input.name, columns: input.columns });
    ctx.db
      .prepare('INSERT INTO agent_tables (table_id, agent_id, row_limit) VALUES (?, ?, ?)')
      .run(table.id, agentId, most);
    return { ...table, rowLimit: most };
  })();
}

/** Changes how many rows the agent may fill. */
export function setAgentTableLimit(ctx: Ctx, tableId: string, most: number): void {
  const value = parseInput(rowLimit, most, 'most rows');
  const done = ctx.db
    .prepare('UPDATE agent_tables SET row_limit = ? WHERE table_id = ?')
    .run(value, tableId);
  if (done.changes === 0) throw notFound('Table', tableId);
}

const readArgs = z
  .object({ table: z.string(), search: z.string().trim().max(200).optional() })
  .strict();
const saveArgs = z
  .object({
    table: z.string(),
    column: z.string(),
    value: z.string().trim().min(1).max(500),
    set: z.record(z.string(), z.string().max(500)).default({}),
  })
  .strict();

/** What an agent can do with its own tables while it works; nothing when it has none. */
export function agentTableTools(
  ctx: Ctx,
  agentId: string,
  seen: Seen,
  note: (step: LoopStep) => void,
): Map<string, ExtraTool> {
  const tables = agentTables(ctx, agentId);
  const out = new Map<string, ExtraTool>();
  if (tables.length === 0) return out;
  const names = tables.map((t) => t.name);
  // Read again each time: a person may have changed or deleted it meanwhile.
  const mine = (name: string): AgentTable => {
    const table = agentTables(ctx, agentId).find(
      (t) => t.name.toLowerCase() === name.trim().toLowerCase(),
    );
    if (table === undefined) {
      throw new SamError('VALIDATION', `You only have these tables: ${names.join(', ')}`);
    }
    return table;
  };
  const about = tables
    .map((t) => `"${t.name}" (columns: ${t.columns.map((c) => c.key).join(', ')})`)
    .join('; ');
  out.set('read_my_table', {
    spec: {
      name: 'read_my_table',
      description: `Read one of your own tables, or only the rows with some words in them. Your tables: ${about}`,
      parameters: {
        type: 'object',
        properties: { table: { type: 'string', enum: names }, search: { type: 'string' } },
        required: ['table'],
      },
    },
    run: (args) => {
      const v = parseInput(readArgs, args, 'table');
      const table = mine(v.table);
      const page = listLookupRows(ctx, table.id, {
        limit: 50,
        ...(v.search === undefined ? {} : { search: v.search }),
      });
      const rows = page.items.map((r) => r.values);
      // What it wrote there can come from customers, so it counts as read from the records.
      seen.sources.add('records');
      seen.data.push(JSON.stringify(rows).toLowerCase());
      note({ kind: 'looked', text: 'read_my_table' });
      return asData({ rows, total: page.total });
    },
  });
  out.set('save_my_row', {
    spec: {
      name: 'save_my_row',
      description:
        'Write in one of your own tables: finds the row where "column" is "value" and changes its other columns to "set", or adds the row when there is none.',
      parameters: {
        type: 'object',
        properties: {
          table: { type: 'string', enum: names },
          column: { type: 'string' },
          value: { type: 'string' },
          set: { type: 'object', additionalProperties: { type: 'string' } },
        },
        required: ['table', 'column', 'value'],
      },
    },
    run: (args) => {
      const v = parseInput(saveArgs, args, 'table row');
      const table = mine(v.table);
      const { added } = upsertLookupRow(ctx, table, v, table.rowLimit);
      note({
        kind: 'changed',
        text: `${added ? 'Added' : 'Changed'} “${v.value}” in its table “${table.name}”`,
      });
      return added ? 'Row added.' : 'Row changed.';
    },
  });
  return out;
}
