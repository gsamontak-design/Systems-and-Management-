import { useId, useState } from 'react';
import { call } from './api.js';
import { Badge, ErrorNote, useAction, useLoad } from './ui.js';

/** Labels on contacts, companies and deals, and the "Made by AI" badge. */
export type LabelledType = 'contact' | 'company' | 'deal';

/** core's BulkResult. */
export interface BulkResult {
  changed: number;
  skipped: { id: string; reason: string }[];
}

/** "Changed 3. Skipped 1: why" */
export function bulkText(r: BulkResult): string {
  const why = [...new Set(r.skipped.map((x) => x.reason))].join('; ');
  return (
    `Changed ${String(r.changed)}.` +
    (r.skipped.length === 0 ? '' : ` Skipped ${String(r.skipped.length)}: ${why}`)
  );
}

/** Marks a record the AI made; `full` also says which AI and who approved it. */
export function AiBadge({ by, full = false }: { by: string | null | undefined; full?: boolean }) {
  if (by == null) return null;
  return (
    <span className="badge badge-ai" title={`Made by ${by}`}>
      {full ? `Made by ${by}` : 'Made by AI'}
    </span>
  );
}

export function LabelChips({ labels }: { labels: string[] | undefined }) {
  return (labels ?? []).map((l) => <Badge key={l}>{l}</Badge>);
}

/** Show only records with one label. Not shown until a label is in use. */
export function LabelFilter({
  type,
  value,
  onChange,
  version,
}: {
  type: LabelledType;
  value: string;
  onChange: (label: string) => void;
  /** Changes when the records do, so a new label turns up in the list. */
  version?: unknown;
}) {
  const known = useLoad<{ label: string; records: number }[]>('labels', { type }, [version]);
  const labels = known.data ?? [];
  if (labels.length === 0 && value === '') return null;
  return (
    <select
      aria-label="Label"
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    >
      <option value="">Any label</option>
      {value !== '' && !labels.some((l) => l.label === value) ? (
        <option value={value}>{value}</option>
      ) : null}
      {labels.map((l) => (
        <option key={l.label} value={l.label}>
          {l.label} ({l.records})
        </option>
      ))}
    </select>
  );
}

/** Adds a label to records or takes it off: for the picked ones in a list. */
export function BulkLabels({
  type,
  ids,
  done,
}: {
  type: LabelledType;
  ids: string[];
  done: () => void;
}) {
  const known = useLoad<{ label: string }[]>('labels', { type });
  const [label, setLabel] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const listId = useId();
  const change = (kind: 'add' | 'remove') => {
    void run(async () => {
      setResult(
        bulkText(await call<BulkResult>('changeLabels', { type, ids, [kind]: [label.trim()] })),
      );
      known.reload();
      done();
    });
  };
  return (
    <>
      <div className="row bulk-labels">
        <input
          aria-label="Label for the picked ones"
          placeholder="Label, e.g. VIP"
          list={listId}
          maxLength={50}
          value={label}
          onChange={(e) => {
            setLabel(e.target.value);
          }}
        />
        <datalist id={listId}>
          {(known.data ?? []).map((l) => (
            <option key={l.label} value={l.label} />
          ))}
        </datalist>
        <button
          type="button"
          disabled={busy || label.trim() === ''}
          onClick={() => {
            change('add');
          }}
        >
          Add label
        </button>
        <button
          type="button"
          disabled={busy || label.trim() === ''}
          onClick={() => {
            change('remove');
          }}
        >
          Take label off
        </button>
      </div>
      <ErrorNote error={error} />
      {result === null ? null : <p role="status">{result}</p>}
    </>
  );
}

/** The labels of one record, with a box to add one and a cross on each to take it off. */
export function RecordLabels({
  type,
  id,
  labels,
  can,
  saved,
}: {
  type: LabelledType;
  id: string;
  labels: string[] | undefined;
  can: (op: string) => boolean;
  saved: () => void;
}) {
  const editable = can('changeLabels');
  const known = useLoad<{ label: string }[]>(editable ? 'labels' : null, { type }, [labels]);
  const [label, setLabel] = useState('');
  const { busy, error, run } = useAction();
  const listId = useId();
  const change = async (patch: { add?: string[]; remove?: string[] }) => {
    const ok = await run(async () => {
      const r = await call<BulkResult>('changeLabels', { type, ids: [id], ...patch });
      if (r.skipped[0] !== undefined) throw new Error(r.skipped[0].reason);
    });
    if (ok) {
      setLabel('');
      saved();
    }
  };
  if (!editable && (labels ?? []).length === 0) return null;
  return (
    <div className="row record-labels" role="group" aria-label="Labels">
      {(labels ?? []).map((l) => (
        <Badge key={l}>
          {l}
          {editable ? (
            <button
              type="button"
              className="link"
              aria-label={`Take off label ${l}`}
              disabled={busy}
              onClick={() => void change({ remove: [l] })}
            >
              ✕
            </button>
          ) : null}
        </Badge>
      ))}
      {editable ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void change({ add: [label.trim()] });
          }}
        >
          <input
            aria-label="New label"
            placeholder="Add a label"
            list={listId}
            maxLength={50}
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
            }}
          />
          <datalist id={listId}>
            {(known.data ?? []).map((l) => (
              <option key={l.label} value={l.label} />
            ))}
          </datalist>
          <button type="submit" className="small" disabled={busy || label.trim() === ''}>
            Add label
          </button>
        </form>
      ) : null}
      <ErrorNote error={error} />
    </div>
  );
}
