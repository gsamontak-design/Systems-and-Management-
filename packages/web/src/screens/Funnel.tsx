import { useState } from 'react';
import { Card, Empty, ErrorNote, Loading, useLoad } from '../ui.js';
import { PeriodPicker } from './Home.js';

const STEPS = {
  visit: 'Visited your website',
  form: 'Answered a form',
  contact: 'Became a contact',
  meeting: 'Booked a meeting',
  deal: 'Had a deal',
  won: 'Won',
} as const;
type Step = keyof typeof STEPS;

interface Report {
  rows: {
    step: Step;
    people: number;
    fromPrevious: number | null;
    fromStart: number | null;
    medianHours: number | null;
  }[];
}

const wait = (hours: number) =>
  hours < 1
    ? 'under an hour'
    : hours < 48
      ? `${String(Math.round(hours))} hours`
      : `${String(Math.round(hours / 24))} days`;
const percent = (share: number | null) => (share === null ? '—' : `${String(share)}%`);

/** How many people get from one step to the next, and how long that takes. */
export function FunnelCard() {
  const [steps, setSteps] = useState<Step[]>(['contact', 'deal', 'won']);
  const [period, setPeriod] = useState('last_90_days');
  const report = useLoad<Report>(steps.length < 2 ? null : 'funnelReport', {
    steps,
    period: { period },
  });
  return (
    <Card title="Funnel" actions={<PeriodPicker value={period} onChange={setPeriod} />}>
      <p className="muted">
        Follows each person who took the first step in this period, through the steps in order.
      </p>
      <div className="row">
        {(Object.keys(STEPS) as Step[]).map((s) => (
          <label key={s} className="check">
            <input
              type="checkbox"
              checked={steps.includes(s)}
              onChange={(e) => {
                setSteps(
                  (Object.keys(STEPS) as Step[]).filter((x) =>
                    x === s ? e.target.checked : steps.includes(x),
                  ),
                );
              }}
            />
            {STEPS[s]}
          </label>
        ))}
      </div>
      <ErrorNote error={report.error} />
      {steps.length < 2 ? (
        <Empty>Pick at least two steps.</Empty>
      ) : report.data === null ? (
        <Loading what="funnel" />
      ) : (
        <div className="table-scroll">
          <table className="table" aria-label="Funnel">
            <thead>
              <tr>
                <th>Step</th>
                <th>People</th>
                <th>From the step before</th>
                <th>From the start</th>
                <th>Typical time from the step before</th>
              </tr>
            </thead>
            <tbody>
              {report.data.rows.map((r) => (
                <tr key={r.step}>
                  <td>{STEPS[r.step]}</td>
                  <td>{r.people}</td>
                  <td>{percent(r.fromPrevious)}</td>
                  <td>{percent(r.fromStart)}</td>
                  <td>{r.medianHours === null ? '—' : wait(r.medianHours)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Visits are those your website sends to SAM. Views of landing pages made in SAM are only
        counted in total, not per person, so they are not in here. Deals with a company but no
        contact are left out.
      </p>
    </Card>
  );
}
