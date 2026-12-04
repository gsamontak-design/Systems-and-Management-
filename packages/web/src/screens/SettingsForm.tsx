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
        const label = `${words(key)}${required.has(key) ? ' *' : ''}`;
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
  const [text, setText] = useState(value === undefined ? '' : JSON.stringify(value, null, 2));
  const [bad, setBad] = useState(false);
  return (
    <Field label={`${label} (JSON)`}>
      <textarea
        rows={4}
        className="mono"
        disabled={disabled}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value.trim() === '') {
            setBad(false);
            onChange(undefined);
            return;
          }
          try {
            onChange(JSON.parse(e.target.value) as unknown);
            setBad(false);
          } catch {
            setBad(true);
          }
        }}
      />
      {bad ? <span className="error small">Not valid JSON yet.</span> : null}
    </Field>
  );
}
