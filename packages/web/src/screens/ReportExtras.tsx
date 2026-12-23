import { useState } from 'react';
import { call } from '../api.js';
import type { Definition } from './Reports.js';
import { Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

/** As core's ReportChoices. */
export interface ReportChoices {
  name: string;
  groupBy: string[];
  sumFields: string[];
  labels: Record<string, string>;
}

/** A question in words; the AI sets the choices of the builder, which stay there to change. */
export function AskForReport({ onReport }: { onReport: (definition: Definition) => void }) {
  const [question, setQuestion] = useState('');
  const [leftOut, setLeftOut] = useState<string[] | null>(null);
  const ask = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setLeftOut(null);
        void ask.run(async () => {
          const r = await call<{ definition: Definition; leftOut: string[] }>('askForReport', {
            question,
          });
          setLeftOut(r.leftOut);
          onReport(r.definition);
        });
      }}
    >
      <Field label="Ask in your own words">
        <input
          value={question}
          maxLength={500}
          placeholder="New leads by source in the last 90 days"
          onChange={(e) => {
            setQuestion(e.target.value);
          }}
        />
      </Field>
      <div className="row">
        <button type="submit" disabled={ask.busy || question.trim().length < 3}>
          {ask.busy ? 'Choosing…' : 'Make this report'}
        </button>
      </div>
      <ErrorNote error={ask.error} />
      {leftOut === null ? null : (
        <div role="status">
          <p className="muted small">
            The AI made the choices below. Check them, and change what isn’t right. The numbers come
            from your records, not from the AI.
          </p>
          {leftOut.length === 0 ? null : (
            <>
              <p className="warn">Not in this report:</p>
              <ul>
                {leftOut.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </form>
  );
}

/** Which records a report is about: "source is website". */
export function OnlyThese({
  object,
  choices,
  words,
  value,
  onChange,
}: {
  object: string;
  choices: ReportChoices;
  words: (field: string) => string;
  value: Record<string, string>;
  onChange: (where: Record<string, string>) => void;
}) {
  const [field, setField] = useState('');
  const values = useLoad<string[]>(field === '' ? null : 'reportValues', { object, field });
  return (
    <div className="wide">
      {Object.entries(value).map(([f, v]) => (
        <p key={f} className="row">
          <span>
            Only where {words(f)} is <strong>{words(v)}</strong>
          </span>
          <button
            type="button"
            className="link"
            aria-label={`Remove: only where ${words(f)} is ${words(v)}`}
            onClick={() => {
              onChange(Object.fromEntries(Object.entries(value).filter(([k]) => k !== f)));
            }}
          >
            Remove
          </button>
        </p>
      ))}
      <div className="row">
        <Field label="Only some of them">
          <select
            value={field}
            onChange={(e) => {
              setField(e.target.value);
            }}
          >
            <option value="">All of them</option>
            {choices.groupBy.map((g) => (
              <option key={g} value={g}>
                Choose by {words(g)}
              </option>
            ))}
          </select>
        </Field>
        {field === '' ? null : (
          <Field label={`Where ${words(field)} is`}>
            <select
              value=""
              onChange={(e) => {
                onChange({ ...value, [field]: e.target.value });
                setField('');
              }}
            >
              <option value="">{values.data?.length === 0 ? 'Nothing yet' : 'Choose'}</option>
              {values.data?.map((v) => (
                <option key={v} value={v}>
                  {words(v)}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      <ErrorNote error={values.error} />
    </div>
  );
}

interface Alerts {
  on: boolean;
  alerts: {
    label: string;
    day: string;
    direction: 'up' | 'down';
    text: string;
    usualText: string;
  }[];
}

const dayName = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });

/** Days on which a number was far from normal. */
export function UnusualNumbers({ can }: { can: (op: string) => boolean }) {
  const a = useLoad<Alerts>('numberAlerts');
  const [on, setOn] = useState<boolean | null>(null);
  const save = useAction();
  const change = can('setNumberAlerts');
  if (a.data === null || (!change && a.data.alerts.length === 0)) return null;
  return (
    <Card title="Unusual numbers">
      <p className="muted">
        Each morning SAM compares yesterday with the same weekday in the eight weeks before: new
        contacts, forms, bookings, support requests and payments. It says nothing while there is too
        little to compare.
      </p>
      {change ? (
        <label className="check">
          <input
            type="checkbox"
            checked={on ?? a.data.on}
            onChange={(e) => {
              const next = e.target.checked;
              setOn(next);
              void save
                .run(() => call('setNumberAlerts', { on: next }))
                .then((ok) => {
                  if (!ok) setOn(!next);
                });
            }}
          />
          Tell me when a number is unusual
        </label>
      ) : null}
      <ErrorNote error={save.error ?? a.error} />
      {a.data.alerts.length === 0 ? (
        <Empty>Nothing unusual so far.</Empty>
      ) : (
        <ul className="list" aria-label="Unusual numbers">
          {a.data.alerts.map((x) => (
            <li key={`${x.label}/${x.day}`}>
              <strong>{x.label}</strong> {x.direction === 'down' ? 'dropped' : 'jumped'} on{' '}
              {dayName(x.day, { weekday: 'long', day: 'numeric', month: 'long' })}: {x.text}. A{' '}
              {dayName(x.day, { weekday: 'long' })} usually has about {x.usualText}.
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
