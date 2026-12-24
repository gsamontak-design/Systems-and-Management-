import { useState } from 'react';
import { call, type LookupTable } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, ErrorNote, Field, go, useAction, useLoad } from '../ui.js';

type AgentTable = LookupTable & { rowLimit: number };

/** The tables one agent fills by itself, which people can read and change like any other. */
export function AgentTablesCard({ agentId }: { agentId: string }) {
  const tables = useLoad<AgentTable[]>('agentTables', { id: agentId });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [columns, setColumns] = useState('');
  const [most, setMost] = useState(100);
  const { busy, error, run } = useAction();
  return (
    <Card title="Tables it keeps">
      <p className="muted">
        A table the agent fills in while it works, for example which suppliers it asked and what
        they said. It can add and change rows in its own tables without asking, and in no others.
      </p>
      <ErrorNote error={tables.error} />
      {tables.data === null || tables.data.length === 0 ? null : (
        <ul className="list">
          {tables.data.map((t) => (
            <li key={t.id}>
              <a href={`#/tables/${t.id}`}>{t.name}</a>{' '}
              <span className="muted">
                {t.columns.map((c) => c.label).join(', ')} · {t.rows} of at most {t.rowLimit} rows
              </span>
              <Limit key={t.rowLimit} table={t} done={tables.reload} />
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await call('addAgentTable', {
                id: agentId,
                name,
                columns: columns
                  .split(/[,\n]/)
                  .map((c) => c.trim())
                  .filter((c) => c !== ''),
                rowLimit: most,
              });
              setAdding(false);
              setName('');
              setColumns('');
              tables.reload();
            });
          }}
        >
          <Field label="Name of the table">
            <input
              value={name}
              required
              maxLength={100}
              placeholder="Suppliers"
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
          <Field label="Its columns, with a comma between them">
            <input
              value={columns}
              required
              placeholder="Supplier, Asked on, Answer"
              onChange={(e) => {
                setColumns(e.target.value);
              }}
            />
          </Field>
          <Field label="The agent stops adding at this many rows">
            <input
              type="number"
              min={1}
              max={500}
              required
              value={most}
              onChange={(e) => {
                setMost(Number(e.target.value));
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Make this table
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Give it a table
        </button>
      )}
    </Card>
  );
}

function Limit({ table, done }: { table: AgentTable; done: () => void }) {
  const [most, setMost] = useState(table.rowLimit);
  return (
    <div className="row">
      <label>
        Most rows in {table.name}{' '}
        <input
          type="number"
          min={1}
          max={500}
          value={most}
          style={{ width: '6em' }}
          onChange={(e) => {
            setMost(Number(e.target.value));
          }}
        />
      </label>
      {most === table.rowLimit ? null : (
        <ActionButton
          label="Save limit"
          run={() => call('setAgentTableLimit', { id: table.id, rowLimit: most })}
          done={done}
        />
      )}
    </div>
  );
}

/** Deleting an agent asks what should happen to the tables it kept. */
export function DeleteCard({ agent }: { agent: { id: string; name: string } }) {
  const tables = useLoad<AgentTable[]>('agentTables', { id: agent.id });
  const [also, setAlso] = useState(false);
  const has = (tables.data ?? []).length > 0;
  return (
    <Card title="Delete this agent">
      <p className="muted">Its results and notes go too. What it changed in SAM stays.</p>
      {has ? (
        <label className="check">
          <input
            type="checkbox"
            checked={also}
            onChange={(e) => {
              setAlso(e.target.checked);
            }}
          />
          Also delete the tables it keeps, with everything in them. Left unticked, they stay on the
          Tables page.
        </label>
      ) : null}
      <ActionButton
        label="Delete agent"
        confirm={
          also
            ? `Delete “${agent.name}” with its results, notes and tables? This can’t be undone.`
            : `Delete “${agent.name}” with its results and notes?`
        }
        run={() => call('deleteAiAgent', { id: agent.id, tables: also })}
        done={() => {
          go('/agents');
        }}
      />
    </Card>
  );
}
