import { useState } from 'react';
import { Card, ErrorNote, Field, useLoad } from '../ui.js';
import { PeriodPicker } from './Home.js';

export interface HistoryDefinition {
  object: string;
  period: string;
  history: { field: string; show: 'month_ends' | 'time_in' | 'who'; value?: string };
}

/** Builds a report on how one detail changed over time. */
export function HistoryReport({
  busy,
  run,
}: {
  busy: boolean;
  run: (definition: HistoryDefinition) => void;
}) {
  const fields = useLoad<Record<string, { field: string; label: string }[]>>('historyReportFields');
  const [object, setObject] = useState('contacts');
  const [field, setField] = useState('lifecycleStage');
  const [show, setShow] = useState<HistoryDefinition['history']['show']>('month_ends');
  const [value, setValue] = useState('');
  const [period, setPeriod] = useState('this_year');
  const list = fields.data?.[object] ?? [];
  return (
    <Card title="How a detail changed over time">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run({
            object,
            period,
            history: {
              field,
              show,
              ...(show === 'who' || value.trim() === '' ? {} : { value: value.trim() }),
            },
          });
        }}
      >
        <div className="form-grid">
          <Field label="Of">
            <select
              value={object}
              onChange={(e) => {
                setObject(e.target.value);
                setField(fields.data?.[e.target.value]?.[0]?.field ?? '');
              }}
            >
              <option value="contacts">Contacts</option>
              <option value="deals">Deals</option>
            </select>
          </Field>
          <Field label="Detail">
            <select
              value={field}
              onChange={(e) => {
                setField(e.target.value);
              }}
            >
              {list.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="What to show">
            <select
              value={show}
              onChange={(e) => {
                setShow(e.target.value as typeof show);
              }}
            >
              <option value="month_ends">How many had each value, month by month</option>
              <option value="time_in">How long they stay in each value</option>
              <option value="who">Who changed it</option>
            </select>
          </Field>
          {show === 'who' ? null : (
            <Field label="Only this value (empty for all)">
              <input
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                }}
              />
            </Field>
          )}
          <Field label="In">
            <PeriodPicker value={period} onChange={setPeriod} />
          </Field>
        </div>
        <ErrorNote error={fields.error} />
        <div className="row">
          <button type="submit" disabled={busy || field === ''}>
            Show changes over time
          </button>
        </div>
      </form>
      <p className="muted small">
        Worked out from each record’s history. Before the first change SAM recorded, a value counts
        as the same since the record was added. Archived records count until they were archived.
      </p>
    </Card>
  );
}
