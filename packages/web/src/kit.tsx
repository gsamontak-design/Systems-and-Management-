import { useState, type ReactNode } from 'react';
import { typedTime } from './api.js';
import { simplePages } from './simple.js';
import { ErrorNote, Field, useAction } from './ui.js';

/** Links between the screens of one area (for example everything about contacts). */
export function Tabs({
  current,
  tabs,
}: {
  current: string;
  tabs: { path: string; label: string; show?: boolean }[];
}) {
  const [all, setAll] = useState(false);
  const simple = all ? null : simplePages();
  const mine = tabs.filter((t) => t.show !== false);
  // In the simple view: the first tab, this one, and those in the short menu.
  const shown =
    simple === null
      ? mine
      : mine.filter((t, i) => i === 0 || t.path === current || simple.has(t.path));
  return (
    <nav className="tabs" aria-label="Sections">
      {shown.map((t) => (
        <a
          key={t.path}
          href={`#/${t.path}`}
          className={t.path === current ? 'tab active' : 'tab'}
          aria-current={t.path === current ? 'page' : undefined}
        >
          {t.label}
        </a>
      ))}
      {shown.length === mine.length ? null : (
        <button
          type="button"
          className="tab"
          onClick={() => {
            setAll(true);
          }}
        >
          Show more
        </button>
      )}
    </nav>
  );
}

export interface FieldSpec {
  key: string;
  label: string;
  type?:
    | 'text'
    | 'email'
    | 'number'
    | 'date'
    | 'datetime'
    | 'url'
    | 'textarea'
    | 'select'
    | 'checkbox'
    | 'password';
  options?: { value: string; label: string }[];
  required?: boolean;
  placeholder?: string;
  /** Wide fields take the whole row. */
  wide?: boolean;
}

export type FormValues = Record<string, string | boolean>;

/** Turns form text into the values SAM expects: numbers, true/false, and no empty strings. */
export function cleanValues(specs: FieldSpec[], values: FormValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of specs) {
    const v = values[s.key];
    if (v === undefined || v === '') continue;
    if (s.type === 'checkbox') out[s.key] = v === true;
    else if (s.type === 'number') out[s.key] = Number(v);
    else if (s.type === 'datetime' && typeof v === 'string') out[s.key] = typedTime(v);
    else out[s.key] = typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

/** One field of a form, drawn from its description. */
export function SpecField({
  spec: s,
  value: v,
  onChange: set,
}: {
  spec: FieldSpec;
  value: string | boolean | undefined;
  onChange: (next: string | boolean) => void;
}) {
  const text = typeof v === 'string' ? v : '';
  if (s.type === 'checkbox') {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={v === true}
          onChange={(e) => {
            set(e.target.checked);
          }}
        />
        {s.label}
      </label>
    );
  }
  return (
    <div className={s.wide === true || s.type === 'textarea' ? 'wide' : undefined}>
      <Field label={s.label}>
        {s.type === 'select' ? (
          <select
            required={s.required}
            value={text}
            onChange={(e) => {
              set(e.target.value);
            }}
          >
            {s.required === true ? null : <option value="">—</option>}
            {(s.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        ) : s.type === 'textarea' ? (
          <textarea
            required={s.required}
            rows={5}
            placeholder={s.placeholder}
            value={text}
            onChange={(e) => {
              set(e.target.value);
            }}
          />
        ) : (
          <input
            type={s.type === 'datetime' ? 'datetime-local' : (s.type ?? 'text')}
            step={s.type === 'number' ? 'any' : undefined}
            required={s.required}
            placeholder={s.placeholder}
            value={text}
            onChange={(e) => {
              set(e.target.value);
            }}
          />
        )}
      </Field>
    </div>
  );
}

/** A simple form from a list of fields. `onSubmit` gets the cleaned values. */
export function SpecForm({
  specs,
  initial = {},
  submit,
  onSubmit,
  onCancel,
  children,
}: {
  specs: FieldSpec[];
  initial?: FormValues;
  submit: string;
  onSubmit: (values: Record<string, unknown>) => Promise<unknown>;
  onCancel?: () => void;
  /** Extra rows; a function is given what has been filled in so far. */
  children?: ReactNode | ((values: FormValues) => ReactNode);
}) {
  const [values, setValues] = useState<FormValues>(initial);
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSubmit(cleanValues(specs, values)));
      }}
    >
      {specs.map((s) => (
        <SpecField
          key={s.key}
          spec={s}
          value={values[s.key]}
          onChange={(next) => {
            setValues((old) => ({ ...old, [s.key]: next }));
          }}
        />
      ))}
      {typeof children === 'function' ? children(values) : children}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {submit}
        </button>
        {onCancel === undefined ? null : (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

/** A button that runs one change and shows what went wrong. */
export function ActionButton({
  label,
  run: work,
  done,
  primary,
  confirm,
}: {
  label: string;
  run: () => Promise<unknown>;
  done?: () => void;
  primary?: boolean;
  confirm?: string;
}) {
  const { busy, error, run } = useAction();
  return (
    <>
      <button
        type="button"
        className={primary === true ? 'primary' : undefined}
        disabled={busy}
        onClick={() => {
          if (confirm !== undefined && !window.confirm(confirm)) return;
          void run(work).then((ok) => {
            if (ok) done?.();
          });
        }}
      >
        {label}
      </button>
      {error === null ? null : (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * Copies a text. Browsers only offer their own way on this computer or over https, so a computer
 * elsewhere on the network (or a refusal) gets the older way.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.style.position = 'fixed';
    box.style.opacity = '0';
    const before = document.activeElement;
    // Inside an open dialog only what is in the dialog can take the focus.
    (before?.closest('dialog') ?? document.body).append(box);
    box.select();
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way without https
    const done = document.execCommand('copy');
    box.remove();
    if (before instanceof HTMLElement) before.focus();
    if (!done)
      throw new Error('Your browser did not let SAM copy this. Select the text and copy it');
  }
}

/** Copy-to-clipboard text box, for links and embed codes. */
export function CopyBox({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Field label={label}>
      <div className="row copy-box">
        <input
          readOnly
          value={value}
          onFocus={(e) => {
            e.target.select();
          }}
        />
        <button
          type="button"
          onClick={() => {
            void copyText(value).then(() => {
              setCopied(true);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </Field>
  );
}

export const opt = (values: readonly string[], label: (v: string) => string = (v) => v) =>
  values.map((v) => ({ value: v, label: label(v) }));

/** Any stored value as short text. */
export function show(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  return JSON.stringify(v);
}

/** Named stretches of days, for "closes next month" and the like (core's DATE_RANGES). */
export const DATE_RANGES: Record<string, string> = {
  last_week: 'Last week',
  this_week: 'This week',
  next_week: 'Next week',
  last_month: 'Last month',
  this_month: 'This month',
  next_month: 'Next month',
  last_quarter: 'Last quarter',
  this_quarter: 'This quarter',
  next_quarter: 'Next quarter',
  last_year: 'Last year',
  this_year: 'This year',
  next_year: 'Next year',
};
