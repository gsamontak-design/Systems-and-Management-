import { useState } from 'react';
import { call, saveFile, type LookupTable } from '../api.js';
import { ActionButton, SpecForm, Tabs, type FieldSpec } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, go, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** Automations and what they look things up in. */
export function AutomationTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'automations', label: 'Automations' },
        { path: 'agents', label: 'AI agents', show: can('aiAgents') },
        { path: 'ai-skills', label: 'AI skills', show: can('aiSkills') },
        { path: 'ai-rules', label: 'What the AI may do', show: can('aiToolRules') },
        { path: 'ai-apps', label: 'Connected apps', show: can('connectedApps') },
        { path: 'tables', label: 'Tables', show: can('lookupTables') },
        { path: 'shared', label: 'Shared values', show: can('sharedValues') },
        { path: 'pdf-layouts', label: 'PDF layouts', show: can('pdfLayouts') },
      ]}
    />
  );
}

/** A labelled file box that hands over the file's name and text. */
export function TextFileInput({
  label,
  accept,
  onText,
}: {
  label: string;
  accept: string;
  onText: (text: string, name: string) => Promise<unknown>;
}) {
  const action = useAction();
  return (
    <>
      <Field label={label}>
        <input
          type="file"
          accept={accept}
          disabled={action.busy}
          onChange={(e) => {
            const box = e.target;
            const file = box.files?.[0];
            if (file === undefined) return;
            void action
              .run(async () => onText(await file.text(), file.name))
              .then(() => {
                // So the same file can be chosen again after a mistake is put right.
                box.value = '';
              });
          }}
        />
      </Field>
      <ErrorNote error={action.error} />
    </>
  );
}

const TABLE_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Table name', required: true },
  {
    key: 'columns',
    label: 'Columns, one per line',
    type: 'textarea',
    required: true,
    placeholder: 'Area\nWho covers it',
  },
];
const lines = (v: unknown) =>
  String(v)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');

export function LookupTables({ can }: { can: Can }) {
  const list = useLoad<LookupTable[]>('lookupTables');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Tables">
        {can('createLookupTable') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New table
          </button>
        ) : null}
      </Header>
      <AutomationTabs current="tables" can={can} />
      <p className="muted">
        Small lists your automations can look things up in, such as which colleague covers which
        area. Use the steps “Look up in a table” and “Add or change a table row”.
      </p>
      {adding ? (
        <Card title="New table">
          <SpecForm
            specs={TABLE_FIELDS}
            submit="Save table"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (v) => {
              const t = await call<LookupTable>('createLookupTable', {
                name: v.name,
                columns: lines(v.columns),
              });
              go(`/tables/${t.id}`);
            }}
          />
          <TextFileInput
            label="Or start from a CSV file (its first line holds the column names)"
            accept=".csv,text/csv"
            onText={async (data, file) => {
              const t = await call<LookupTable>('createLookupTable', {
                name: file.replace(/\.csv$/i, ''),
                data,
              });
              go(`/tables/${t.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="tables" />
      ) : list.data.length === 0 ? (
        <Empty>No tables yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Table</th>
              <th>Columns</th>
              <th>Rows</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((t) => (
              <tr key={t.id}>
                <td>
                  <a href={`#/tables/${t.id}`}>{t.name}</a>
                </td>
                <td>{t.columns.map((c) => c.label).join(', ')}</td>
                <td>{t.rows}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

interface LookupRow {
  id: string;
  values: Record<string, string>;
}
const PAGE = 50;

export function LookupTablePage({ id, can }: { id: string; can: Can }) {
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<LookupRow | 'new' | 'table' | null>(null);
  const [replace, setReplace] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const data = useLoad<{ table: LookupTable; items: LookupRow[]; total: number }>('lookupTable', {
    id,
    search,
    offset,
  });
  if (data.data === null) {
    return data.error === null ? <Loading what="table" /> : <ErrorNote error={data.error} />;
  }
  const { table, items, total } = data.data;
  const change = can('saveLookupRow');
  const close = () => {
    setEditing(null);
  };
  const saved = () => {
    close();
    data.reload();
  };
  return (
    <>
      <Header title={table.name}>
        <input
          type="search"
          aria-label="Search rows"
          placeholder="Search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
        />
        {change ? (
          <>
            <button
              type="button"
              className="primary"
              onClick={() => {
                setEditing('new');
              }}
            >
              Add a row
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing('table');
              }}
            >
              Name and columns
            </button>
          </>
        ) : null}
        <ActionButton
          label="Download as CSV"
          run={async () => {
            const f = await call<{ filename: string; csv: string }>('exportLookupTable', { id });
            saveFile(f.filename, f.csv, 'text/csv;charset=utf-8');
          }}
        />
        {change ? (
          <ActionButton
            label="Delete table"
            confirm={`Delete “${table.name}” and its rows? This can't be undone.`}
            run={() => call('deleteLookupTable', { id })}
            done={() => {
              go('/tables');
            }}
          />
        ) : null}
      </Header>
      <AutomationTabs current="tables" can={can} />
      <ErrorNote error={data.error} />
      {editing === 'table' ? (
        <Card title="Name and columns">
          <EditTable table={table} onCancel={close} onSaved={saved} />
        </Card>
      ) : editing === null ? null : (
        <Card title={editing === 'new' ? 'New row' : 'Edit row'}>
          <SpecForm
            key={editing === 'new' ? 'new' : editing.id}
            specs={table.columns.map((c) => ({ key: c.key, label: c.label }))}
            initial={editing === 'new' ? {} : editing.values}
            submit="Save row"
            onCancel={close}
            onSubmit={async (values) => {
              await call('saveLookupRow', {
                tableId: id,
                values,
                ...(editing === 'new' ? {} : { id: editing.id }),
              });
              saved();
            }}
          />
        </Card>
      )}
      {items.length === 0 ? (
        <Empty>{search === '' ? 'No rows yet.' : 'No rows match.'}</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {table.columns.map((c) => (
                <th key={c.key}>{c.label}</th>
              ))}
              {change ? <th /> : null}
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                {table.columns.map((c) => (
                  <td key={c.key}>{r.values[c.key] ?? ''}</td>
                ))}
                {change ? (
                  <td>
                    <div className="row">
                      <button
                        type="button"
                        onClick={() => {
                          setEditing(r);
                        }}
                      >
                        Edit
                      </button>
                      <ActionButton
                        label="Delete"
                        confirm="Delete this row?"
                        run={() => call('deleteLookupRow', { tableId: id, id: r.id })}
                        done={data.reload}
                      />
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {total > PAGE ? (
        <div className="row">
          <button
            type="button"
            disabled={offset === 0}
            onClick={() => {
              setOffset(offset - PAGE);
            }}
          >
            Previous
          </button>
          <span className="muted">
            {offset + 1} to {Math.min(offset + PAGE, total)} of {total}
          </span>
          <button
            type="button"
            disabled={offset + PAGE >= total}
            onClick={() => {
              setOffset(offset + PAGE);
            }}
          >
            Next
          </button>
        </div>
      ) : null}
      {change ? (
        <Card title="Bring in rows from a CSV file">
          <p className="muted">
            The first line must hold the column names:{' '}
            {table.columns.map((c) => c.label).join(', ')}.
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={replace}
              onChange={(e) => {
                setReplace(e.target.checked);
              }}
            />
            Delete the rows that are here now
          </label>
          <TextFileInput
            label="CSV file with rows"
            accept=".csv,text/csv"
            onText={async (text) => {
              setNote(null);
              const r = await call<{ added: number }>('importLookupRows', {
                id,
                data: text,
                replace,
              });
              setNote(`${String(r.added)} row${r.added === 1 ? '' : 's'} added.`);
              data.reload();
            }}
          />
          {note === null ? null : <p role="status">{note}</p>}
        </Card>
      ) : null}
    </>
  );
}

/** Renames a table and its columns, adds new ones, and takes out the ones left empty. */
function EditTable({
  table,
  onCancel,
  onSaved,
}: {
  table: LookupTable;
  onCancel: () => void;
  onSaved: () => void;
}) {
  return (
    <SpecForm
      specs={[
        { key: 'name', label: 'Table name', required: true },
        ...table.columns.map((c) => ({ key: `col.${c.key}`, label: `Column “${c.label}”` })),
        { key: 'add', label: 'New columns, one per line', type: 'textarea' as const },
      ]}
      initial={{
        name: table.name,
        ...Object.fromEntries(table.columns.map((c) => [`col.${c.key}`, c.label])),
      }}
      submit="Save changes"
      onCancel={onCancel}
      onSubmit={async (v) => {
        const kept = table.columns.flatMap((c) => {
          const label = v[`col.${c.key}`];
          return typeof label === 'string' ? [{ key: c.key, label }] : [];
        });
        const gone = table.columns.length - kept.length;
        if (
          gone > 0 &&
          !window.confirm('Take out the columns you left empty, with everything in them?')
        ) {
          return;
        }
        await call('updateLookupTable', {
          id: table.id,
          patch: {
            name: v.name,
            columns: [...kept, ...lines(v.add ?? '').map((label) => ({ label }))],
          },
        });
        onSaved();
      }}
    >
      <p className="muted small">Leave a column empty to take it out.</p>
    </SpecForm>
  );
}

interface SharedValue {
  name: string;
  value: string;
  updatedAt: string;
}

export function SharedValues({ can }: { can: Can }) {
  const list = useLoad<SharedValue[]>('sharedValues');
  const [editing, setEditing] = useState<SharedValue | 'new' | null>(null);
  const change = can('saveSharedValue');
  const close = () => {
    setEditing(null);
  };
  return (
    <>
      <Header title="Shared values">
        {change ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New shared value
          </button>
        ) : null}
      </Header>
      <AutomationTabs current="shared" can={can} />
      <p className="muted">
        Something you mention in many places, like a phone number or a price. Put its tag in any
        automation, email or snippet, and change it here once. Not for passwords or keys: those
        belong in <a href="#/settings">Settings</a>, under Connections.
      </p>
      {editing === null ? null : (
        <Card title={editing === 'new' ? 'New shared value' : `Change ${editing.name}`}>
          <SpecForm
            key={editing === 'new' ? 'new' : editing.name}
            specs={[
              ...(editing === 'new'
                ? [{ key: 'name', label: 'Short name (e.g. shop_phone)', required: true }]
                : []),
              { key: 'value', label: 'Value', type: 'textarea', required: true, wide: true },
            ]}
            initial={editing === 'new' ? {} : { value: editing.value }}
            submit="Save value"
            onCancel={close}
            onSubmit={async (v) => {
              await call('saveSharedValue', editing === 'new' ? v : { ...v, name: editing.name });
              close();
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="shared values" />
      ) : list.data.length === 0 ? (
        <Empty>No shared values yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Tag</th>
              <th>Value</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((s) => (
              <tr key={s.name}>
                <td>
                  <code>{`{{shared.${s.name}}}`}</code>
                </td>
                <td className="pre">{s.value}</td>
                <td>
                  {change ? (
                    <div className="row">
                      <button
                        type="button"
                        onClick={() => {
                          setEditing(s);
                        }}
                      >
                        Change {s.name}
                      </button>
                      <ActionButton
                        label={`Delete ${s.name}`}
                        run={() => call('deleteSharedValue', { name: s.name })}
                        done={list.reload}
                      />
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The settings of the steps that use a table: which one, which column, and what to look for. */
export function LookupFields({
  action,
  params,
  stepId,
  disabled,
  onChange,
}: {
  action: 'find_row' | 'save_row';
  params: Record<string, unknown>;
  /** Left out inside "Repeat for each item", where the step's result can't be used by name. */
  stepId?: string;
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const tables = useLoad<LookupTable[]>('lookupTables');
  const text = (key: string) => (typeof params[key] === 'string' ? params[key] : '');
  const named = text('table').toLowerCase();
  const table = tables.data?.find((t) => t.id === params.table || t.name.toLowerCase() === named);
  const set = (params.set ?? {}) as Record<string, string>;
  if (tables.data?.length === 0) {
    return (
      <p className="muted small">
        There are no tables yet. <a href="#/tables">Make one first</a>.
      </p>
    );
  }
  return (
    <div className="settings-form">
      <ErrorNote error={tables.error} />
      <Field label="Which table *">
        <select
          disabled={disabled}
          value={table?.id ?? ''}
          onChange={(e) => {
            onChange({ table: e.target.value, value: text('value') });
          }}
        >
          <option value="">Choose…</option>
          {(tables.data ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </Field>
      {table === undefined ? null : (
        <>
          <Field label="Find the row where *">
            <select
              disabled={disabled}
              value={text('column')}
              onChange={(e) => {
                const { [e.target.value]: _own, ...others } = set;
                onChange({
                  ...params,
                  column: e.target.value,
                  ...(params.set === undefined ? {} : { set: others }),
                });
              }}
            >
              <option value="">Choose a column…</option>
              {table.columns.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="is *">
            <input
              disabled={disabled}
              placeholder="{{custom.area}}"
              value={text('value')}
              onChange={(e) => {
                onChange({ ...params, value: e.target.value });
              }}
            />
          </Field>
          {action === 'save_row' ? (
            <fieldset className="choices" disabled={disabled}>
              <legend>What to put in it (empty boxes are left as they are)</legend>
              {table.columns
                .filter((c) => c.key !== params.column)
                .map((c) => (
                  <Field key={c.key} label={`Set ${c.label}`}>
                    <input
                      value={set[c.key] ?? ''}
                      onChange={(e) => {
                        const { [c.key]: _old, ...others } = set;
                        onChange({
                          ...params,
                          set:
                            e.target.value === '' ? others : { ...others, [c.key]: e.target.value },
                        });
                      }}
                    />
                  </Field>
                ))}
            </fieldset>
          ) : stepId === undefined ? null : (
            <p className="muted small">
              Later steps can use{' '}
              {table.columns.map((c) => `{{steps.${stepId}.${c.key}}}`).join(', ')}. To deal with no
              match, add “Choose a path” on {`{{steps.${stepId}.found}}`}, which is yes or no.
            </p>
          )}
        </>
      )}
    </div>
  );
}
