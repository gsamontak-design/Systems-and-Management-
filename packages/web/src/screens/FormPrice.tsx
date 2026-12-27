import { useState } from 'react';
import { Field, useLoad } from '../ui.js';

export interface FormPrice {
  start: number;
  spreadPercent: number;
  parts: { field: string; is: string | null; amount: number }[];
  bookingSlug: string | null;
}
interface Question {
  key: string;
  label: string;
  type: string;
  options?: string[];
}

/** What a price can count: each answer of a question, or a number for each one. */
const countable = (fields: Question[]) =>
  fields.flatMap((f): { field: string; is: string | null; label: string }[] =>
    f.type === 'number'
      ? [{ field: f.key, is: null, label: `${f.label}: for each one` }]
      : f.type === 'checkbox'
        ? [{ field: f.key, is: 'yes', label: `${f.label}: when ticked` }]
        : f.type === 'select' || f.type === 'choices'
          ? (f.options ?? []).map((is) => ({ field: f.key, is, label: `${f.label}: ${is}` }))
          : [],
  );

/** The price as it can be saved: amounts of questions that are gone fall away. */
export const cleanPrice = (price: FormPrice | null, fields: Question[]): FormPrice | null =>
  price === null
    ? null
    : {
        ...price,
        parts: countable(fields).flatMap(({ field, is }) =>
          price.parts.filter((p) => p.field === field && p.is === is && p.amount !== 0),
        ),
      };

function Amount({
  label,
  value,
  min,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  onChange: (n: number) => void;
}) {
  // Kept as typed, so "12." doesn't jump while someone is typing.
  const [text, setText] = useState(value === 0 ? '' : String(value));
  return (
    <Field label={label}>
      <input
        type="number"
        step="0.01"
        min={min}
        value={text}
        placeholder="0"
        onChange={(e) => {
          setText(e.target.value);
          onChange(e.target.value === '' ? 0 : Number(e.target.value));
        }}
      />
    </Field>
  );
}

/** An instant price: what each answer adds. Visitors see a range as soon as they send the form. */
export function FormPriceFields({
  value,
  fields,
  onChange,
}: {
  value: FormPrice | null;
  fields: Question[];
  onChange: (next: FormPrice | null) => void;
}) {
  const pages = useLoad<{ slug: string; title: string }[]>('bookingPages');
  const answers = countable(fields);
  return (
    <div className="wide stack">
      <label className="check">
        <input
          type="checkbox"
          checked={value !== null}
          onChange={(e) => {
            onChange(
              e.target.checked
                ? { start: 0, spreadPercent: 10, parts: [], bookingSlug: null }
                : null,
            );
          }}
        />
        Show an instant price after sending
      </label>
      {value === null ? null : (
        <>
          <p className="muted">
            Visitors see a range and that it is an estimate. SAM makes a draft quote for you to
            check and send. Leave an amount empty when an answer changes nothing.
          </p>
          <div className="form-grid">
            <Amount
              label="Price to start with"
              min={0}
              value={value.start}
              onChange={(start) => {
                onChange({ ...value, start });
              }}
            />
            <Field label="Range, up and down (percent)">
              <input
                type="number"
                min={0}
                max={50}
                required
                value={value.spreadPercent}
                onChange={(e) => {
                  onChange({ ...value, spreadPercent: Math.round(Number(e.target.value)) });
                }}
              />
            </Field>
            {answers.map(({ field, is, label }) => (
              <Amount
                key={`${field}=${is ?? ''}`}
                label={`Adds for ${label}`}
                value={value.parts.find((p) => p.field === field && p.is === is)?.amount ?? 0}
                onChange={(amount) => {
                  onChange({
                    ...value,
                    parts: [
                      ...value.parts.filter((p) => p.field !== field || p.is !== is),
                      { field, is, amount },
                    ],
                  });
                }}
              />
            ))}
            <Field label="Then offer to book">
              <select
                value={value.bookingSlug ?? ''}
                onChange={(e) => {
                  onChange({ ...value, bookingSlug: e.target.value || null });
                }}
              >
                <option value="">Nothing</option>
                {(pages.data ?? []).map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.title}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {answers.length === 0 ? (
            <p className="muted">
              Add a question with a number, a pick-list or a tick box to change the price.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
