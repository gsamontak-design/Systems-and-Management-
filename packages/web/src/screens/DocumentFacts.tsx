import { useState } from 'react';
import { useLoad } from '../ui.js';

interface Row {
  label: string;
  saveTo: string;
}

/** "Invoice number" becomes invoiceNumber, the name later steps use; never the same one twice. */
export function factNames(labels: readonly string[]): string[] {
  const used = new Set(['allFound', 'file']);
  return labels.map((label, i) => {
    const words = label
      .normalize('NFD')
      .replace(/[^a-zA-Z0-9 _-]/g, '')
      .split(/[ _-]+/)
      .filter((w) => w !== '');
    const joined = words
      .map((w, j) => (j === 0 ? w.charAt(0).toLowerCase() : w.charAt(0).toUpperCase()) + w.slice(1))
      .join('')
      .slice(0, 36);
    const start = /^[a-z]/.test(joined) ? joined : `fact${String(i + 1)}`;
    let name = start;
    for (let n = 2; used.has(name); n++) name = `${start}${String(n)}`;
    used.add(name);
    return name;
  });
}

/** The settings of "Read a document": the facts to look for, in the owner's own words. */
export function DocumentFactsFields({
  params,
  stepId,
  disabled,
  onChange,
}: {
  params: Record<string, unknown>;
  stepId: string;
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const fields = useLoad<{ key: string; label: string }[]>('customFields', {
    objectType: 'contact',
  });
  const [rows, setRows] = useState<Row[]>(() => {
    const facts = (params.facts ?? []) as { name: string; description?: string; saveTo?: string }[];
    return facts.length === 0
      ? [{ label: '', saveTo: '' }]
      : facts.map((f) => ({ label: f.description ?? f.name, saveTo: f.saveTo ?? '' }));
  });
  const update = (next: Row[]) => {
    setRows(next);
    const named = next.filter((r) => r.label.trim() !== '');
    const names = factNames(named.map((r) => r.label));
    onChange(
      named.length === 0
        ? {}
        : {
            facts: named.map((r, i) => ({
              name: names[i],
              description: r.label.trim(),
              ...(r.saveTo === '' ? {} : { saveTo: r.saveTo }),
            })),
          },
    );
  };
  const change = (i: number, patch: Partial<Row>) => {
    update(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  const names = factNames(rows.map((r) => r.label).filter((l) => l.trim() !== ''));
  return (
    <fieldset className="choices" disabled={disabled}>
      <legend>What should SAM look for? *</legend>
      {rows.map((r, i) => (
        <div className="row doc-fact" key={i}>
          <input
            aria-label={`Fact ${String(i + 1)}`}
            placeholder="e.g. Invoice number"
            maxLength={200}
            value={r.label}
            onChange={(e) => {
              change(i, { label: e.target.value });
            }}
          />
          <select
            aria-label={`Save fact ${String(i + 1)} on the contact`}
            value={r.saveTo}
            onChange={(e) => {
              change(i, { saveTo: e.target.value });
            }}
          >
            <option value="">Do not save it on the contact</option>
            {(fields.data ?? []).map((f) => (
              <option key={f.key} value={f.key}>
                Save as {f.label}
              </option>
            ))}
          </select>
          {rows.length === 1 ? null : (
            <button
              type="button"
              aria-label={`Remove fact ${String(i + 1)}`}
              onClick={() => {
                update(rows.filter((_, j) => j !== i));
              }}
            >
              ✕
            </button>
          )}
        </div>
      ))}
      {rows.length >= 12 ? null : (
        <button
          type="button"
          onClick={() => {
            setRows([...rows, { label: '', saveTo: '' }]);
          }}
        >
          Look for one more
        </button>
      )}
      {names.length === 0 ? null : (
        <p className="muted small">
          Later steps can use {names.map((n) => `{{steps.${stepId}.${n}}}`).join(', ')}. A fact that
          is not in the document says “not found”. To deal with that, add “Choose a path” on{' '}
          {`{{steps.${stepId}.allFound}}`}, which is yes or no.
        </p>
      )}
    </fieldset>
  );
}
