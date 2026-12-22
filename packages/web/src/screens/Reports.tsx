import { useState } from 'react';
import { call, money, moneyByCurrency, type ReportResult } from '../api.js';
import { Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { PeriodPicker } from './Home.js';
import { MissingRates } from '../currency.js';
import { SalesGoals, WhatChanged } from './SalesGoals.js';
import { FunnelCard } from './Funnel.js';
import { AskForReport, OnlyThese, UnusualNumbers, type ReportChoices } from './ReportExtras.js';
import { HistoryReport, type HistoryDefinition } from './HistoryReport.js';
import {
  ActivityGoals,
  CompetitorsCard,
  Leaderboard,
  ReportEmails,
  ReportFiles,
  SideBySide,
} from './WorkReports.js';

interface SavedReport {
  id: string;
  name: string;
  definition: Definition;
}
export interface Definition {
  object: string;
  measure?: 'count' | 'sum' | 'average';
  field?: string;
  groupBy?: string;
  /** Only records with these values. */
  where?: Record<string, string>;
  period?: string;
  /** Puts the period before next to it. */
  compare?: boolean;
  /** How one detail changed over time (built in a card of its own). */
  history?: HistoryDefinition['history'];
}
interface DashboardRun {
  dashboard: { id: string; name: string };
  reports: (ReportResult & { id?: string; problem?: string })[];
}

const OBJECTS: Record<string, string> = {
  contacts: 'Contacts',
  deals: 'Deals',
  tickets: 'Tickets',
  invoices: 'Invoices',
  payments: 'Payments',
  events: 'Activity',
  messages: 'Messages',
  bookings: 'Bookings',
};
const words = (s: string) => s.replaceAll('_', ' ').replaceAll('.', ' ');

/** A simple bar chart from report rows. */
export function Bars({ result }: { result: ReportResult }) {
  const max = Math.max(1, ...result.rows.map((r) => r.value));
  if (result.rows.length === 0) {
    // Not grouped by anything: the answer is one number.
    return result.total === 0 ? (
      <Empty>No data in this period.</Empty>
    ) : (
      <div>
        <strong className="kpi-value">{result.totalText}</strong>
        <MissingRates codes={result.missingRates} />
      </div>
    );
  }
  return (
    <div className="bars" role="table" aria-label={result.title}>
      {result.rows.map((r) => (
        <div className="bar-row" role="row" key={r.key}>
          <span role="cell" className="bar-key">
            {r.key}
          </span>
          <span role="cell" className="bar-track">
            <span
              className="bar"
              style={{ width: `${String(Math.max(2, (r.value / max) * 100))}%` }}
            />
          </span>
          <span role="cell" className="bar-value">
            {r.text}
          </span>
        </div>
      ))}
      <p className="muted small">Total: {result.totalText}</p>
      <MissingRates codes={result.missingRates} />
    </div>
  );
}

export function Reports({ can }: { can: (op: string) => boolean }) {
  const fields = useLoad<Record<string, ReportChoices>>('reportFields');
  const saved = useLoad<SavedReport[]>('reports');
  const dashboards = useLoad<{ id: string; name: string; reportIds: string[] }[]>('dashboards');
  const [def, setDef] = useState<Definition>({
    object: 'contacts',
    groupBy: 'source',
    period: 'this_month',
  });
  const [result, setResult] = useState<ReportResult | null>(null);
  // What the result on screen was made from, which is what its files hold.
  const [ran, setRan] = useState<Definition | null>(null);
  const [name, setName] = useState('');
  const [board, setBoard] = useState<DashboardRun | null>(null);
  const action = useAction();
  const f = fields.data?.[def.object];
  // The business's own fields go by the name it gave them.
  const named = (s: string) => f?.labels[s] ?? words(s);

  const runIt = (d: Definition) => {
    if (d.history === undefined) setDef(d);
    void action.run(async () => {
      setResult(await call<ReportResult>('report', { definition: d }));
      setRan(d);
    });
  };

  return (
    <>
      <Header title="Reports" />
      <div className="grid2">
        <Card title="Build a report">
          <AskForReport onReport={runIt} />
          <div className="form-grid">
            <Field label="Count">
              <select
                value={def.object}
                onChange={(e) => {
                  setDef({
                    object: e.target.value,
                    period: def.period ?? 'this_month',
                    ...(def.compare === true ? { compare: true } : {}),
                  });
                }}
              >
                {Object.entries(fields.data ?? {}).map(([k, v]) => (
                  <option key={k} value={k}>
                    {OBJECTS[k] ?? v.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Measure">
              <select
                value={
                  def.measure === undefined || def.measure === 'count'
                    ? 'count'
                    : `${def.measure}:${def.field ?? ''}`
                }
                onChange={(e) => {
                  const [measure, field] = e.target.value.split(':');
                  const { measure: _m, field: _f, ...rest } = def;
                  setDef(
                    measure === 'count'
                      ? rest
                      : { ...rest, measure: measure as 'sum' | 'average', field: field ?? '' },
                  );
                }}
              >
                <option value="count">How many</option>
                {f?.sumFields.flatMap((s) => [
                  <option key={`sum:${s}`} value={`sum:${s}`}>
                    Total {named(s)}
                  </option>,
                  <option key={`average:${s}`} value={`average:${s}`}>
                    Average {named(s)}
                  </option>,
                ])}
              </select>
            </Field>
            <Field label="Grouped by">
              <select
                value={def.groupBy ?? ''}
                onChange={(e) => {
                  const { groupBy: _g, ...rest } = def;
                  setDef(e.target.value === '' ? rest : { ...rest, groupBy: e.target.value });
                }}
              >
                <option value="">Nothing (one number)</option>
                {f?.groupBy.map((g) => (
                  <option key={g} value={g}>
                    {named(g)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Period">
              <PeriodPicker
                value={def.period ?? 'this_month'}
                onChange={(p) => {
                  const { compare: _c, ...rest } = def;
                  // There is nothing before all time.
                  setDef({ ...(p === 'all_time' ? rest : def), period: p });
                }}
              />
            </Field>
            {def.period === 'all_time' ? null : (
              <label className="check">
                <input
                  type="checkbox"
                  checked={def.compare === true}
                  onChange={(e) => {
                    const { compare: _c, ...rest } = def;
                    setDef(e.target.checked ? { ...rest, compare: true } : rest);
                  }}
                />
                Compare with the period before
              </label>
            )}
            {f === undefined ? null : (
              <OnlyThese
                key={def.object}
                object={def.object}
                choices={f}
                words={named}
                value={def.where ?? {}}
                onChange={(where) => {
                  const { where: _w, ...rest } = def;
                  setDef(Object.keys(where).length === 0 ? rest : { ...rest, where });
                }}
              />
            )}
          </div>
          <div className="row">
            <button
              type="button"
              className="primary"
              onClick={() => {
                runIt(def);
              }}
              disabled={action.busy}
            >
              Run report
            </button>
          </div>
          <ErrorNote error={action.error} />
          {result === null ? null : (
            <>
              <h3>{result.title}</h3>
              <Bars result={result} />
              <SideBySide result={result} />
              {ran === null ? null : (
                <p>
                  <ReportFiles name={result.title} of={{ definition: ran }} />
                </p>
              )}
              {can('saveReport') ? (
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void action
                      .run(() => call('saveReport', { name, definition: ran ?? def }))
                      .then((ok) => {
                        if (ok) setName('');
                        saved.reload();
                      });
                  }}
                >
                  <input
                    aria-label="Report name"
                    placeholder="Name to save it as"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                    }}
                  />
                  <button type="submit" disabled={name.trim() === ''}>
                    Save report
                  </button>
                </form>
              ) : null}
            </>
          )}
        </Card>
        <Card title="Saved reports">
          {saved.data?.length === 0 ? <Empty>Saved reports show here.</Empty> : null}
          <ul className="list">
            {saved.data?.map((r) => (
              <li key={r.id} className="row between">
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    runIt(r.definition);
                  }}
                >
                  {r.name}
                </button>
                {can('deleteReport') ? (
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => {
                      void action
                        .run(() => call('deleteReport', { id: r.id }))
                        .then(() => {
                          saved.reload();
                          dashboards.reload();
                        });
                    }}
                  >
                    Delete
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <h3>Dashboards</h3>
          <ul className="list">
            {dashboards.data?.map((d) => (
              <li key={d.id} className="row between">
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    void action.run(async () => {
                      setBoard(await call<DashboardRun>('dashboard', { id: d.id }));
                    });
                  }}
                >
                  {d.name}
                </button>
                <span className="muted small">
                  {d.reportIds.length} report{d.reportIds.length === 1 ? '' : 's'}
                </span>
              </li>
            ))}
          </ul>
          {can('createDashboard') && (saved.data?.length ?? 0) > 0 ? (
            <button
              type="button"
              onClick={() => {
                const n = (dashboards.data?.length ?? 0) + 1;
                void action
                  .run(() =>
                    call('createDashboard', {
                      dashboard: {
                        name: `Dashboard ${String(n)}`,
                        reportIds: (saved.data ?? []).slice(0, 12).map((r) => r.id),
                      },
                    }),
                  )
                  .then(dashboards.reload);
              }}
            >
              New dashboard from saved reports
            </button>
          ) : null}
        </Card>
      </div>
      <UnusualNumbers can={can} />
      <HistoryReport
        busy={action.busy}
        run={(d) => {
          runIt(d);
          // The answer shows in the first card.
          window.scrollTo(0, 0);
        }}
      />
      <ReportEmails reports={saved.data ?? []} can={can} />
      {board === null ? null : (
        <Card title={board.dashboard.name}>
          <div className="grid2">
            {board.reports.map((r, i) => (
              <div key={i}>
                <h3>{r.title}</h3>
                {r.problem === undefined ? (
                  <>
                    <Bars result={r} />
                    <SideBySide result={r} />
                  </>
                ) : (
                  <p className="warn">{r.problem}</p>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}
      <div className="grid2">
        <SalesGoals can={can} />
        <WhatChanged />
      </div>
      <div className="grid2">
        <ActivityGoals can={can} />
        <Leaderboard />
      </div>
      {can('funnelReport') ? <FunnelCard /> : null}
      <div className="grid2">
        <Forecast />
        <Attribution />
      </div>
      <SalesActivity />
      <LostReasons />
      <CompetitorsCard />
    </>
  );
}

function LostReasons() {
  const [period, setPeriod] = useState('last_90_days');
  const r = useLoad<{
    rows: { reason: string; count: number; amountCents: Record<string, number> }[];
  }>('lostReasonReport', { period: { period } });
  return (
    <Card title="Why deals are lost" actions={<PeriodPicker value={period} onChange={setPeriod} />}>
      <ErrorNote error={r.error} />
      {r.data?.rows.length === 0 ? <Empty>No deals lost in this period.</Empty> : null}
      <div className="table-scroll">
        <table className="table" aria-label="Why deals are lost">
          <tbody>
            {r.data?.rows.map((x) => (
              <tr key={x.reason}>
                <td>{x.reason}</td>
                <td>{x.count === 1 ? '1 deal' : `${String(x.count)} deals`}</td>
                <td>{moneyByCurrency(x.amountCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function SalesActivity() {
  const [days, setDays] = useState(7);
  const rows = useLoad<{ by: string; calls: number; connected: number; meetings: number }[]>(
    'activityCounts',
    { days },
  );
  return (
    <Card
      title="Calls and meetings"
      actions={
        <select
          aria-label="Activity period"
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
          }}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      }
    >
      <ErrorNote error={rows.error} />
      {rows.data === null ? null : rows.data.length === 0 ? (
        <Empty>No calls or meetings logged. Log them from a contact's page.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Who</th>
                <th>Calls</th>
                <th>Reached</th>
                <th>Meetings</th>
              </tr>
            </thead>
            <tbody>
              {rows.data.map((r) => (
                <tr key={r.by}>
                  <td>{r.by}</td>
                  <td>{r.calls}</td>
                  <td>{r.connected}</td>
                  <td>{r.meetings}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

interface ForecastData {
  currency: string;
  months: { month: string; expected: string; openDeals: number }[];
  totalExpectedCents: number;
  overdue: { deals: number };
  otherCurrency: number;
}

function Forecast() {
  const f = useLoad<ForecastData>('forecast', { months: 6 });
  return (
    <Card title="Sales forecast">
      <ErrorNote error={f.error} />
      {f.data === null ? null : (
        <>
          <p>
            Expected over 6 months:{' '}
            <strong>{money(f.data.totalExpectedCents, f.data.currency)}</strong>
          </p>
          <div className="table-scroll">
            <table className="table">
              <tbody>
                {f.data.months.map((m) => (
                  <tr key={m.month}>
                    <td>{m.month}</td>
                    <td>{m.expected}</td>
                    <td className="muted">{m.openDeals} open deals</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {f.data.overdue.deals > 0 ? (
            <p className="warn">{f.data.overdue.deals} deals are past their close date.</p>
          ) : null}
          {f.data.otherCurrency > 0 ? (
            <p className="muted small" role="note">
              {f.data.otherCurrency} deals or subscriptions are left out: their currency has no
              exchange rate yet. <a href="#/settings">Add rates in Settings</a>
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

function Attribution() {
  const [model, setModel] = useState('linear');
  const [period, setPeriod] = useState('last_90_days');
  const a = useLoad<{
    rows: { source: string; campaign: string; revenue: string; leads: number }[];
  }>('attribution', { model, period });
  return (
    <Card
      title="What brings in money"
      actions={
        <span className="row">
          <select
            aria-label="Credit model"
            value={model}
            onChange={(e) => {
              setModel(e.target.value);
            }}
          >
            <option value="first">First touch</option>
            <option value="last">Last touch</option>
            <option value="linear">Shared</option>
          </select>
          <PeriodPicker value={period} onChange={setPeriod} />
        </span>
      }
    >
      <ErrorNote error={a.error} />
      {a.data?.rows.length === 0 ? <Empty>No tracked sources yet.</Empty> : null}
      <div className="table-scroll">
        <table className="table">
          <tbody>
            {a.data?.rows.map((r) => (
              <tr key={`${r.source}/${r.campaign}`}>
                <td>{r.source}</td>
                <td className="muted">{r.campaign}</td>
                <td>{r.revenue}</td>
                <td>{r.leads} leads</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
