import { useState } from 'react';
import { call, money, type Kpi, type Page, type Task } from '../api.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';

export const PERIOD_LABELS: Record<string, string> = {
  today: 'Today',
  last_7_days: 'Last 7 days',
  last_30_days: 'Last 30 days',
  last_90_days: 'Last 90 days',
  this_month: 'This month',
  last_month: 'Last month',
  this_quarter: 'This quarter',
  this_year: 'This year',
  last_year: 'Last year',
  all_time: 'All time',
};

export function PeriodPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <select
      aria-label="Period"
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    >
      {Object.entries(PERIOD_LABELS).map(([k, label]) => (
        <option key={k} value={k}>
          {label}
        </option>
      ))}
    </select>
  );
}

interface HotLead {
  contactId: string;
  name: string;
  score: number;
  lifecycleStage: string;
}

export function Home({ can }: { can: (op: string) => boolean }) {
  const [period, setPeriod] = useState('this_month');
  const overview = useLoad<{ kpis: Kpi[] }>('overview', { period });
  const hot = useLoad<HotLead[]>(can('hotLeads') ? 'hotLeads' : null, { limit: 5 });
  const tasks = useLoad<Page<Task>>('tasks', { status: 'open', limit: 8 });
  const owed = useLoad<{ currency: string; openCents: number; overdueCents: number }[]>(
    can('receivables') ? 'receivables' : null,
  );
  return (
    <>
      <Header title="Home">
        <PeriodPicker value={period} onChange={setPeriod} />
      </Header>
      <ErrorNote error={overview.error} />
      {overview.data === null ? (
        overview.error === null ? (
          <Loading what="your numbers" />
        ) : null
      ) : (
        <div className="kpis">
          {overview.data.kpis.map((k) => (
            <div className="kpi" key={k.key}>
              <span className="kpi-label">{k.label}</span>
              <strong className="kpi-value">{k.text}</strong>
              {k.change === null ? null : (
                <span className={k.change >= 0 ? 'up' : 'down'}>
                  {k.change >= 0 ? '▲' : '▼'} {Math.abs(k.change)}%
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="grid2">
        <Card title="To do">
          <ErrorNote error={tasks.error} />
          {tasks.data?.items.length === 0 ? <Empty>Nothing to do. Nice!</Empty> : null}
          <ul className="list">
            {tasks.data?.items.map((t) => (
              <li key={t.id} className="row between">
                <label className="row">
                  <input
                    type="checkbox"
                    aria-label={`Done: ${t.title}`}
                    disabled={!can('setTaskDone')}
                    onChange={() => {
                      void call('setTaskDone', { id: t.id, done: true }).then(tasks.reload);
                    }}
                  />
                  {t.title}
                </label>
                {t.priority === 'high' ? <Badge tone="warn">high</Badge> : null}
              </li>
            ))}
          </ul>
        </Card>
        {hot.data === null ? null : (
          <Card title="Hottest leads">
            {hot.data.length === 0 ? <Empty>No scored leads yet.</Empty> : null}
            <ul className="list">
              {hot.data.map((l) => (
                <li key={l.contactId} className="row between">
                  <a href={`#/contacts/${l.contactId}`}>{l.name}</a>
                  <Badge tone="good">{l.score}</Badge>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {owed.data === null ? null : (
          <Card title="Money owed to you">
            {owed.data.length === 0 ? <Empty>No unpaid invoices.</Empty> : null}
            <ul className="list">
              {owed.data.map((r) => (
                <li key={r.currency} className="row between">
                  <span>{money(r.openCents, r.currency)} open</span>
                  {r.overdueCents > 0 ? (
                    <Badge tone="bad">{money(r.overdueCents, r.currency)} overdue</Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </>
  );
}
