import { useState } from 'react';
import type { JsonSchema } from '../api.js';
import { Field } from '../ui.js';

const LONG = /body|message|text|html|details|note|instructions|guidance/i;
const words = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase();

function kind(s: JsonSchema): string {
  if (s.enum !== undefined) return 'enum';
  if (s.type === 'array' && s.items?.type === 'string' && s.items.enum === undefined) {
    return 'lines';
  }
  if (s.type === 'array' && s.items?.enum !== undefined) return 'choices';
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type;
  return t ?? 'json';
}

/** A form for an action's settings, drawn from its JSON Schema. */
export function SettingsForm({
  schema,
  value,
  disabled,
  onChange,
}: {
  schema: JsonSchema;
  value: Record<string, unknown>;
  disabled: boolean;
  onChange: (v: Record<string, unknown>) => void;
}) {
  const props = Object.entries(schema.properties ?? {});
  const required = new Set(schema.required ?? []);
  const set = (key: string, v: unknown) => {
    const next = { ...value };
    if (v === undefined || v === '') Reflect.deleteProperty(next, key);
    else next[key] = v;
    onChange(next);
  };
  if (props.length === 0) return <p className="muted small">No settings needed.</p>;
  return (
    <div className="settings-form">
      {props.map(([key, s]) => {
        const label = `${s.title ?? words(key)}${required.has(key) ? ' *' : ''}`;
        const current = value[key];
        switch (kind(s)) {
          case 'enum':
            return (
              <Field key={key} label={label}>
                <select
                  disabled={disabled}
                  value={typeof current === 'string' ? current : ''}
                  onChange={(e) => {
                    set(key, e.target.value);
                  }}
                >
                  <option value="">—</option>
                  {(s.enum ?? []).map((o) => (
                    <option key={String(o)} value={String(o)}>
                      {String(o)}
                    </option>
                  ))}
                </select>
              </Field>
            );
          case 'boolean':
            return (
              <label key={key} className="row">
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={current === true}
                  onChange={(e) => {
                    set(key, e.target.checked ? true : undefined);
                  }}
                />
                {label}
              </label>
            );
          case 'integer':
          case 'number':
            return (
              <Field key={key} label={label}>
                <input
                  type="number"
                  disabled={disabled}
                  value={typeof current === 'number' ? current : ''}
                  {...(s.minimum === undefined ? {} : { min: s.minimum })}
                  {...(s.maximum === undefined || s.maximum > 1e12 ? {} : { max: s.maximum })}
                  onChange={(e) => {
                    set(key, e.target.value === '' ? undefined : Number(e.target.value));
                  }}
                />
              </Field>
            );
          case 'choices': {
            const picked = Array.isArray(current) ? current.map(String) : [];
            return (
              <fieldset key={key} className="choices">
                <legend>{label}</legend>
                {(s.items?.enum ?? []).map((o) => {
                  const v = String(o);
                  return (
                    <label key={v} className="check">
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={picked.includes(v)}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...picked, v]
                            : picked.filter((x) => x !== v);
                          set(key, next.length === 0 ? undefined : next);
                        }}
                      />
                      {words(v)}
                    </label>
                  );
                })}
              </fieldset>
            );
          }
          case 'lines':
            return (
              <Field key={key} label={`${label} (one per line)`}>
                <textarea
                  rows={4}
                  disabled={disabled}
                  value={Array.isArray(current) ? current.join('\n') : ''}
                  onChange={(e) => {
                    const lines = e.target.value.split('\n');
                    set(key, lines.length === 1 && lines[0] === '' ? undefined : lines);
                  }}
                  onBlur={(e) => {
                    const lines = e.target.value
                      .split('\n')
                      .map((l) => l.trim())
                      .filter((l) => l !== '');
                    set(key, lines.length === 0 ? undefined : lines);
                  }}
                />
              </Field>
            );
          case 'string':
            return (
              <Field key={key} label={label}>
                {LONG.test(key) ? (
                  <textarea
                    rows={4}
                    disabled={disabled}
                    value={typeof current === 'string' ? current : ''}
                    onChange={(e) => {
                      set(key, e.target.value);
                    }}
                  />
                ) : (
                  <input
                    disabled={disabled}
                    value={typeof current === 'string' ? current : ''}
                    onChange={(e) => {
                      set(key, e.target.value);
                    }}
                  />
                )}
              </Field>
            );
          default:
            return (
              <JsonField
                key={key}
                label={label}
                value={current}
                disabled={disabled}
                onChange={(v) => {
                  set(key, v);
                }}
              />
            );
        }
      })}
    </div>
  );
}

const flat = (v: unknown): v is Record<string, string | number | boolean> =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.values(v).every((x) => typeof x !== 'object');

/** Name + value rows for free-form settings (like a web request body), code kept aside. */
function JsonField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (v: unknown) => void;
}) {
  const [rows, setRows] = useState<[string, string][]>(
    flat(value) ? Object.entries(value).map(([k, v]) => [k, String(v)]) : [],
  );
  const [codeEdits, setCodeEdits] = useState(0);
  // shortcut: picker saves every value as text; numbers or true/false need Edit as code.
  const update = (next: [string, string][]) => {
    setRows(next);
    const named = next.filter(([k]) => k.trim() !== '');
    onChange(named.length === 0 ? undefined : Object.fromEntries(named));
  };
  return (
    <fieldset className="choices" disabled={disabled}>
      <legend>{label}</legend>
      {value === undefined || flat(value) ? (
        <div key={codeEdits}>
          {rows.map(([k, v], i) => (
            <div className="row filter-row" key={i}>
              <input
                aria-label={`${label} name ${String(i + 1)}`}
                placeholder="Name"
                value={k}
                onChange={(e) => {
                  update(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)));
                }}
              />
              <input
                aria-label={`${label} value ${String(i + 1)}`}
                placeholder="Value"
                value={v}
                onChange={(e) => {
                  update(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)));
                }}
              />
              <button
                type="button"
                aria-label={`Remove ${label} ${String(i + 1)}`}
                onClick={() => {
                  update(rows.filter((_, j) => j !== i));
                }}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => {
              setRows([...rows, ['', '']]);
            }}
          >
            Add a line
          </button>
        </div>
      ) : (
        <p className="muted small">
          This one is too detailed for the simple boxes. Change it as code below.
        </p>
      )}
      <CodeEditor
        label={label}
        value={value}
        disabled={disabled}
        onChange={(v) => {
          setRows(flat(v) ? Object.entries(v).map(([k, x]) => [k, String(x)]) : []);
          setCodeEdits((n) => n + 1);
          onChange(v);
        }}
      />
    </fieldset>
  );
}

/** The raw JSON, folded away under "Edit as code" for people who want it. */
export function CodeEditor({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (v: unknown) => void;
}) {
  const pretty = (v: unknown) => (v === undefined ? '' : JSON.stringify(v, null, 2));
  const json = value === undefined ? '' : JSON.stringify(value);
  const [seen, setSeen] = useState(json);
  const [text, setText] = useState(pretty(value));
  const [bad, setBad] = useState(false);
  if (json !== seen) {
    // the simple boxes changed it: show the new code
    setSeen(json);
    setText(pretty(value));
    setBad(false);
  }
  return (
    <details className="code-editor">
      <summary>Edit as code</summary>
      <textarea
        rows={6}
        className="mono"
        aria-label={`${label} (JSON)`}
        disabled={disabled}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value.trim() === '') {
            setBad(false);
            setSeen('');
            onChange(undefined);
            return;
          }
          try {
            const v = JSON.parse(e.target.value) as unknown;
            setBad(false);
            setSeen(JSON.stringify(v));
            onChange(v);
          } catch {
            setBad(true);
          }
        }}
      />
      {bad ? <span className="error small">Not valid JSON yet.</span> : null}
    </details>
  );
}
