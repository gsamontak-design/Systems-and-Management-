import { useState } from 'react';
import { call, day } from '../api.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, go, useAction, useLoad } from '../ui.js';

interface ObjectField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'date' | 'select';
  options?: string[];
  required?: boolean;
}
interface CustomObject {
  key: string;
  label: string;
  plural: string;
  fields: ObjectField[];
}
interface CustomRecord {
  id: string;
  name: string;
  contactId: string | null;
  values: Record<string, string | number | boolean>;
  createdAt: string;
}

/** The business's own kinds of record: pets, cars, properties… */
export function Records({
  can,
  objectKey,
}: {
  can: (op: string) => boolean;
  objectKey: string | undefined;
}) {
  const objects = useLoad<CustomObject[]>('objects');
  const [defining, setDefining] = useState(false);
  const current = objects.data?.find((o) => o.key === objectKey) ?? objects.data?.[0];
  return (
    <>
      <Header title="Records">
        {objects.data?.map((o) => (
          <button
            type="button"
            key={o.key}
            className={o.key === current?.key ? 'chip on' : 'chip'}
            onClick={() => {
              go(`/records/${o.key}`);
            }}
          >
            {o.plural}
          </button>
        ))}
        {can('defineObject') ? (
          <button
            type="button"
            onClick={() => {
              setDefining(true);
            }}
          >
            New kind of record
          </button>
        ) : null}
      </Header>
      <ErrorNote error={objects.error} />
      {defining ? (
        <DefineObject
          onDone={(key) => {
            setDefining(false);
            objects.reload();
            if (key !== null) go(`/records/${key}`);
          }}
        />
      ) : null}
      {objects.data === null ? (
        objects.error === null ? (
          <Loading what="records" />
        ) : null
      ) : current === undefined ? (
        <Empty>
          Keep track of anything your business has, like pets, cars or properties. Start with “New
          kind of record”.
        </Empty>
      ) : (
        <ObjectRecords object={current} can={can} />
      )}
    </>
  );
}

function ObjectRecords({ object, can }: { object: CustomObject; can: (op: string) => boolean }) {
  const [search, setSearch] = useState('');
  const list = useLoad<{ items: CustomRecord[] }>('records', {
    object: object.key,
    filter: search.trim() === '' ? { limit: 200 } : { search: search.trim(), limit: 200 },
  });
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string | number | boolean>>({});
  const action = useAction();
  return (
    <>
      {can('createRecord') ? (
        <Card title={`New ${object.label.toLowerCase()}`}>
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(() => call('createRecord', { object: object.key, record: { name, values } }))
                .then((ok) => {
                  if (ok) {
                    setName('');
                    setValues({});
                  }
                  list.reload();
                });
            }}
          >
            <Field label="Name *">
              <input
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                }}
                required
              />
            </Field>
            {object.fields.map((f) => (
              <Field key={f.key} label={`${f.label}${f.required === true ? ' *' : ''}`}>
                {f.type === 'select' ? (
                  <select
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => {
                      setValues({ ...values, [f.key]: e.target.value });
                    }}
                  >
                    <option value="">—</option>
                    {f.options?.map((o) => (
                      <option key={o}>{o}</option>
                    ))}
                  </select>
                ) : f.type === 'boolean' ? (
                  <input
                    type="checkbox"
                    checked={values[f.key] === true}
                    onChange={(e) => {
                      setValues({ ...values, [f.key]: e.target.checked });
                    }}
                  />
                ) : (
                  <input
                    type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => {
                      const next = { ...values };
                      if (e.target.value === '') Reflect.deleteProperty(next, f.key);
                      else
                        next[f.key] = f.type === 'number' ? Number(e.target.value) : e.target.value;
                      setValues(next);
                    }}
                  />
                )}
              </Field>
            ))}
            <ErrorNote error={action.error} />
            <div className="row">
              <button type="submit" className="primary" disabled={action.busy}>
                Add
              </button>
            </div>
          </form>
        </Card>
      ) : null}
      <Card
        title={object.plural}
        actions={
          <input
            type="search"
            aria-label={`Search ${object.plural}`}
            placeholder="Search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        }
      >
        <ErrorNote error={list.error} />
        {list.data?.items.length === 0 ? <Empty>None yet.</Empty> : null}
        {list.data === null || list.data.items.length === 0 ? null : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                {object.fields.map((f) => (
                  <th key={f.key}>{f.label}</th>
                ))}
                <th>Contact</th>
                <th>Added</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  {object.fields.map((f) => (
                    <td key={f.key}>
                      {r.values[f.key] === undefined ? '—' : String(r.values[f.key])}
                    </td>
                  ))}
                  <td>
                    {r.contactId === null ? '—' : <a href={`#/contacts/${r.contactId}`}>view</a>}
                  </td>
                  <td>{day(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

function DefineObject({ onDone }: { onDone: (key: string | null) => void }) {
  const [label, setLabel] = useState('');
  const [fields, setFields] = useState<ObjectField[]>([]);
  const action = useAction();
  const key = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'x$1');
  return (
    <Card title="New kind of record">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action
            .run(() => call('defineObject', { object: { key, label: label.trim(), fields } }))
            .then((ok) => {
              if (ok) onDone(key);
            });
        }}
      >
        <Field label="What is it called? (e.g. Pet)">
          <input
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
            }}
            required
          />
        </Field>
        <h3>Fields</h3>
        {fields.map((f, i) => (
          <div className="row" key={i}>
            <input
              aria-label={`Field ${String(i + 1)} name`}
              placeholder="Field name"
              value={f.label}
              onChange={(e) => {
                const v = e.target.value;
                setFields(
                  fields.map((x, n) =>
                    n === i
                      ? {
                          ...x,
                          label: v,
                          key:
                            v
                              .toLowerCase()
                              .replace(/[^a-z0-9]+/g, '_')
                              .replace(/^_+|_+$/g, '') || 'field',
                        }
                      : x,
                  ),
                );
              }}
            />
            <select
              aria-label={`Field ${String(i + 1)} type`}
              value={f.type}
              onChange={(e) => {
                const type = e.target.value as ObjectField['type'];
                setFields(
                  fields.map((x, n) =>
                    n === i
                      ? type === 'select'
                        ? { ...x, type, options: ['Yes', 'No'] }
                        : { key: x.key, label: x.label, type }
                      : x,
                  ),
                );
              }}
            >
              <option value="text">text</option>
              <option value="number">number</option>
              <option value="date">date</option>
              <option value="boolean">yes/no</option>
              <option value="select">choice</option>
            </select>
            {f.type === 'select' ? (
              <input
                aria-label={`Field ${String(i + 1)} choices`}
                placeholder="Choices, comma separated"
                value={(f.options ?? []).join(', ')}
                onChange={(e) => {
                  const options = e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                  setFields(fields.map((x, n) => (n === i ? { ...x, options } : x)));
                }}
              />
            ) : null}
            <button
              type="button"
              className="link danger"
              onClick={() => {
                setFields(fields.filter((_, n) => n !== i));
              }}
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className="link"
          onClick={() => {
            setFields([...fields, { key: '', label: '', type: 'text' }]);
          }}
        >
          Add a field
        </button>
        <ErrorNote error={action.error} />
        <div className="row">
          <button type="submit" className="primary" disabled={action.busy || key === ''}>
            Create
          </button>
          <button
            type="button"
            onClick={() => {
              onDone(null);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}
