import { useState } from 'react';
import { boxTime, call, money, type Kpi, type Page, type Task } from '../api.js';
import { ChatPanel, suggestionsFor } from '../assistant.js';
import { MarketingBento } from '../bento.js';
import { MissingRates } from '../currency.js';
import { MorningList } from './Night.js';
import { HomeStart } from './Start.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { locale, say } from '../language.js';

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

function greeting(now: Date): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

const LONG_DATE = new Intl.DateTimeFormat(locale(), {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});

export function Home({ can, name }: { can: (op: string) => boolean; name?: string }) {
  const [period, setPeriod] = useState('this_month');
  const overview = useLoad<{ kpis: Kpi[]; missingRates?: string[] }>('overview', { period });
  const hot = useLoad<HotLead[]>(can('hotLeads') ? 'hotLeads' : null, { limit: 5 });
  const tasks = useLoad<Page<Task>>('tasks', { status: 'open', limit: 8 });
  const owed = useLoad<{ currency: string; openCents: number; overdueCents: number }[]>(
    can('receivables') ? 'receivables' : null,
  );
  // The clock where they are, so the greeting and the date are right.
  const now = new Date(boxTime(new Date()));
  const first = name?.split(/\s+/)[0];
  const open = tasks.data?.items.length ?? 0;
  return (
    <>
      <Header title="Home">
        <PeriodPicker value={period} onChange={setPeriod} />
      </Header>
      <section className="hero" aria-label="Today">
        <div>
          <p className="hero-date">{LONG_DATE.format(now)}</p>
          <p className="hero-title">
            {greeting(now)}
            {first === undefined || first === '' ? '' : `, ${first}`}
          </p>
          <p className="hero-sub">
            {tasks.data === null
              ? 'Here is how the business is doing.'
              : open === 0
                ? 'Nothing left to do. Ask SAM what to work on next.'
                : `${String(open)} ${open === 1 ? 'thing' : 'things'} to do. Ask SAM below, or pick one off the list.`}
          </p>
        </div>
      </section>
      <HomeStart can={can} />
      <MorningList can={can} />
      <div className="home-grid">
        {can('ask') ? (
          <section className="card ai-card home-chat" aria-label="AI chat">
            <ChatPanel can={can} label="Ask SAM" suggestions={suggestionsFor('general')} />
          </section>
        ) : null}
        <div className="home-left">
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
        </div>
        <div className="home-right">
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
      </div>
      <ErrorNote error={overview.error} />
      {overview.data === null ? (
        overview.error === null ? (
          <Loading what="your numbers" />
        ) : null
      ) : can('report') ? (
        <MarketingBento kpis={overview.data.kpis} period={period} />
      ) : (
        <div className="kpis home-kpis">
          {overview.data.kpis.map((k) => (
            <div className="kpi" key={k.key}>
              <span className="kpi-label">{say(k.label)}</span>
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
      <MissingRates codes={overview.data?.missingRates} />
    </>
  );
}
