import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface Kind {
  key: string;
  label: string;
  plural: string;
}
export interface Relation {
  id: string;
  label: string;
  otherLabel: string;
  other: Kind;
  many: boolean;
  outward: boolean;
}
type Related = Relation & { records: { id: string; name: string; archived: boolean }[] };

/** Search and choose one of the business's own records. */
export function OwnRecordPicker({
  object,
  label,
  value,
  without = [],
  onChange,
}: {
  object: string;
  label: string;
  value: string;
  without?: string[];
  onChange: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const list = useLoad<{ items: { id: string; name: string }[] }>('records', {
    object,
    filter: { limit: 100, ...(search.trim() === '' ? {} : { search: search.trim() }) },
  });
  return (
    <span className="row">
      <input
        type="search"
        aria-label={`Search for ${label.toLowerCase()}`}
        placeholder="Search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
      />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        <option value="">Choose…</option>
        {(list.data?.items ?? [])
          .filter((r) => !without.includes(r.id))
          .map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
      </select>
    </span>
  );
}

/** What one record is linked to, with adding and taking off. */
export function RecordLinksCard({
  record,
  can,
  close,
}: {
  record: { id: string; name: string };
  can: Can;
  close: () => void;
}) {
  const load = useLoad<Related[]>('relatedRecords', { recordId: record.id });
  const { busy, error, run } = useAction();
  const set = (r: Related, otherId: string, linked: boolean) =>
    run(() =>
      call('setRecordLink', {
        recordId: record.id,
        relationId: r.id,
        otherId,
        outward: r.outward,
        linked,
      }),
    ).then(load.reload);
  return (
    <Card
      title={`Links of ${record.name}`}
      actions={
        <button type="button" onClick={close}>
          Close
        </button>
      }
    >
      <ErrorNote error={error ?? load.error} />
      {load.data?.map((r) => (
        <section key={`${r.id}${String(r.outward)}`} aria-label={r.label}>
          <h3>{r.label}</h3>
          {r.records.length === 0 ? <Empty>None yet.</Empty> : null}
          <ul className="list" aria-label={`${r.label} of ${record.name}`}>
            {r.records.map((x) => (
              <li key={x.id} className="row between">
                <span>
                  <a href={`#/records/${r.other.key}`}>{x.name}</a>{' '}
                  {x.archived ? <Badge tone="warn">Archived</Badge> : null}
                </span>
                {can('setRecordLink') ? (
                  <button type="button" disabled={busy} onClick={() => void set(r, x.id, false)}>
                    {`Unlink ${x.name}`}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {can('setRecordLink') ? (
            <Field
              label={
                r.many || r.records.length === 0
                  ? `Link a ${r.other.label.toLowerCase()}`
                  : `Link another ${r.other.label.toLowerCase()} instead`
              }
            >
              <OwnRecordPicker
                object={r.other.key}
                label={`Choose for ${r.label}`}
                value=""
                without={[record.id, ...r.records.map((x) => x.id)]}
                onChange={(id) => {
                  if (id !== '') void set(r, id, true);
                }}
              />
            </Field>
          ) : null}
        </section>
      ))}
    </Card>
  );
}

/** How this kind of record links to the business's other kinds. */
export function RelationsCard({
  object,
  objects,
  relations,
  changed,
}: {
  object: Kind;
  objects: Kind[];
  relations: Relation[];
  changed: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [to, setTo] = useState(object.key);
  const [label, setLabel] = useState('');
  const [otherLabel, setOtherLabel] = useState('');
  const [many, setMany] = useState(true);
  const { busy, error, run } = useAction();
  const other = objects.find((o) => o.key === to) ?? object;
  return (
    <Card
      title={`How ${object.plural.toLowerCase()} link to other records`}
      actions={
        adding ? undefined : (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
            }}
          >
            Add a link field
          </button>
        )
      }
    >
      {relations.length === 0 && !adding ? (
        <Empty>
          None yet. A link field connects two kinds of record, such as a visit and the pet it was
          for.
        </Empty>
      ) : null}
      <ul className="list" aria-label="Link fields">
        {relations.map((r) => (
          <li key={`${r.id}${String(r.outward)}`} className="row between">
            <span>
              <strong>{r.label}</strong>: {r.many ? 'any number of' : 'one of'}{' '}
              {r.other.plural.toLowerCase()}{' '}
              <span className="muted small">(there it is called “{r.otherLabel}”)</span>
            </span>
            <RemoveRelation relation={r} done={changed} />
          </li>
        ))}
      </ul>
      {adding ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('addRelation', { object: object.key, to, label, otherLabel, many }),
            ).then((ok) => {
              if (!ok) return;
              setAdding(false);
              setLabel('');
              setOtherLabel('');
              changed();
            });
          }}
        >
          <Field label="Links to">
            <select
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
              }}
            >
              {objects.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.plural}
                </option>
              ))}
            </select>
          </Field>
          <Field label={`How many for one ${object.label.toLowerCase()}`}>
            <select
              value={many ? 'many' : 'one'}
              onChange={(e) => {
                setMany(e.target.value === 'many');
              }}
            >
              <option value="many">Any number</option>
              <option value="one">One</option>
            </select>
          </Field>
          <Field label={`Name on a ${object.label.toLowerCase()}`}>
            <input
              required
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
              }}
            />
          </Field>
          <Field label={`Name on the ${other.label.toLowerCase()} at the other end`}>
            <input
              required
              value={otherLabel}
              onChange={(e) => {
                setOtherLabel(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Add link field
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
      ) : null}
    </Card>
  );
}

function RemoveRelation({ relation, done }: { relation: Relation; done: () => void }) {
  const [links, setLinks] = useState<number | null>(null);
  const { busy, error, run } = useAction();
  if (links === null) {
    return (
      <span>
        <button
          type="button"
          className="link danger"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setLinks(await call<number>('relationLinks', { id: relation.id }));
            });
          }}
        >
          {`Remove “${relation.label}”`}
        </button>
        <ErrorNote error={error} />
      </span>
    );
  }
  return (
    <span>
      {links === 0
        ? 'Nothing is linked with it. '
        : `This removes ${String(links)} ${links === 1 ? 'link' : 'links'} for good. The records stay. `}
      <ActionButton
        label="Remove link field"
        run={() => call('deleteRelation', { id: relation.id, links })}
        done={done}
      />
      <button
        type="button"
        onClick={() => {
          setLinks(null);
        }}
      >
        Keep it
      </button>
    </span>
  );
}
