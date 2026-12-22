import { useState } from 'react';
import { call, day, downloadFrom, money, when, type Deal, type ReportResult } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { useTeam } from '../owners.js';
import { Badge, Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { PeriodPicker } from './Home.js';
import { months } from './SalesGoals.js';

type Can = (op: string) => boolean;
export const count = (n: number, one: string) => `${String(n)} ${n === 1 ? one : `${one}s`}`;

// ---------------------------------------------------------------- Deals

interface NoStep {
  dealId: string;
  name: string;
  stageName: string;
  amountCents: number | null;
  currency: string;
  ownerName: string | null;
}

/** Open deals nobody has planned anything for. `version` changes when they should be re-read. */
export function useNoNextStep(version: unknown): NoStep[] {
  return useLoad<NoStep[]>('dealsWithoutNextStep', {}, [version]).data ?? [];
}

export function NoNextStepCard({ deals }: { deals: NoStep[] }) {
  const [open, setOpen] = useState(false);
  if (deals.length === 0) return null;
  return (
    <details
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
      }}
    >
      <summary>
        {count(deals.length, 'open deal')} {deals.length === 1 ? 'has' : 'have'} no next step
      </summary>
      {open ? (
        <Card>
          <p className="muted">
            Nothing is planned for these: no task on the deal and no booking ahead. Open one and add
            a task.
          </p>
          <ul className="list" aria-label="Deals with no next step">
            {deals.map((d) => (
              <li key={d.dealId} className="row between">
                <a href={`#/deals/${d.dealId}`}>{d.name}</a>
                <span className="muted">
                  {d.stageName} · {money(d.amountCents, d.currency)} · {d.ownerName ?? 'No owner'}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </details>
  );
}

/** Who else the customer looks at: typed, or one named before. */
export function CompetitorInput({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (name: string) => void;
  label: string;
}) {
  const names = useLoad<string[]>('competitorNames');
  return (
    <Field label={label}>
      <input
        list="competitors"
        maxLength={100}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      <datalist id="competitors">
        {names.data?.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </Field>
  );
}

/** On a deal's page: name the competitor, or change it. */
export function DealCompetitor({ deal, done }: { deal: Deal; done: () => void }) {
  const [name, setName] = useState(deal.competitor ?? '');
  const { busy, error, run } = useAction();
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        const competitor = name.trim() === '' ? null : name.trim();
        void run(() => call('updateDeal', { id: deal.id, patch: { competitor } })).then((ok) => {
          if (ok) done();
        });
      }}
    >
      <CompetitorInput label="Competitor on this deal" value={name} onChange={setName} />
      <button type="submit" disabled={busy || name.trim() === (deal.competitor ?? '')}>
        Save competitor
      </button>
      <ErrorNote error={error} />
    </form>
  );
}

/** Who deals are lost to, and why. */
export function CompetitorsCard() {
  const [period, setPeriod] = useState('last_90_days');
  const r = useLoad<{
    rows: {
      competitor: string;
      won: number;
      lost: number;
      lostCents: Record<string, number>;
      reasons: { reason: string; count: number }[];
    }[];
  }>('competitorReport', { period: { period } });
  return (
    <Card title="Competitors" actions={<PeriodPicker value={period} onChange={setPeriod} />}>
      <ErrorNote error={r.error} />
      {r.data === null ? null : r.data.rows.length === 0 ? (
        <Empty>
          No finished deals with a competitor in this period. Name one on the deal, or when you mark
          it lost.
        </Empty>
      ) : (
        <div className="table-scroll">
          <table className="table" aria-label="Competitors">
            <thead>
              <tr>
                <th>Competitor</th>
                <th>Lost to them</th>
                <th>Won against them</th>
                <th>Worth of lost deals</th>
                <th>Why lost</th>
              </tr>
            </thead>
            <tbody>
              {r.data.rows.map((x) => (
                <tr key={x.competitor}>
                  <td>{x.competitor}</td>
                  <td>{x.lost}</td>
                  <td>{x.won}</td>
                  <td>
                    {Object.entries(x.lostCents)
                      .map(([currency, cents]) => money(cents, currency))
                      .join(' + ') || '—'}
                  </td>
                  <td>
                    {x.reasons.map((y) => `${y.reason} (${String(y.count)})`).join(', ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Goals and the leaderboard

const KINDS: Record<string, string> = {
  calls: 'Calls',
  meetings: 'Meetings held',
  tickets: 'Tickets solved',
};

function MonthPicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (month: string) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    >
      {months().map((m) => (
        <option key={m.value} value={m.value}>
          {m.label}
        </option>
      ))}
    </select>
  );
}
const thisMonth = () => new Date().toISOString().slice(0, 7);

export function ActivityGoals({ can }: { can: Can }) {
  const [month, setMonth] = useState(thisMonth);
  const r = useLoad<{
    goals: {
      id: string;
      name: string;
      kind: string;
      target: number;
      done: number;
      percent: number;
    }[];
  }>('activityGoals', { month });
  const team = useTeam();
  const [who, setWho] = useState<string | null>(null);
  const [kind, setKind] = useState('calls');
  const [target, setTarget] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card
      title="Goals for calls, meetings and tickets"
      actions={
        <MonthPicker label="Month of the activity goals" value={month} onChange={setMonth} />
      }
    >
      <ErrorNote error={error ?? r.error} />
      {r.data?.goals.length === 0 ? <Empty>No goals for this month yet.</Empty> : null}
      <ul className="list">
        {r.data?.goals.map((g) => {
          const text = `${String(g.done)} of ${String(g.target)} (${String(g.percent)}%)`;
          const label = `${KINDS[g.kind] ?? g.kind} for ${g.name}`;
          return (
            <li key={g.id}>
              <div className="row between">
                <span>
                  <strong>{g.name}</strong> {KINDS[g.kind] ?? g.kind}
                </span>
                <span>{text}</span>
                {can('deleteActivityGoal') ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Remove goal: ${label}`}
                    onClick={() => {
                      void run(() => call('deleteActivityGoal', { id: g.id })).then(r.reload);
                    }}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
              <div
                className="bar-track"
                role="progressbar"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.min(100, g.percent)}
                aria-valuetext={text}
              >
                <span className="bar" style={{ width: `${String(Math.min(100, g.percent))}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
      {can('saveActivityGoal') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('saveActivityGoal', {
                goal: { userId: who, month, kind, target: Number(target) },
              }),
            ).then((ok) => {
              if (!ok) return;
              setTarget('');
              r.reload();
            });
          }}
        >
          <select
            aria-label="Goal for"
            value={who ?? ''}
            onChange={(e) => {
              setWho(e.target.value === '' ? null : e.target.value);
            }}
          >
            <option value="">The whole team</option>
            {team.members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <select
            aria-label="What to count"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
            }}
          >
            {Object.entries(KINDS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <input
            type="number"
            min="1"
            step="1"
            required
            aria-label="How many"
            placeholder="How many"
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
            }}
          />
          <button type="submit" disabled={busy}>
            Add goal
          </button>
        </form>
      ) : null}
    </Card>
  );
}

/** Everyone's month next to each other, most won first. */
export function Leaderboard() {
  const [month, setMonth] = useState(thisMonth);
  const r = useLoad<{
    currency: string;
    rows: {
      userId: string;
      name: string;
      wonCents: number;
      dealsWon: number;
      calls: number;
      meetings: number;
      tickets: number;
    }[];
    unconverted: number;
  }>('leaderboard', { month });
  return (
    <Card
      title="Leaderboard"
      actions={<MonthPicker label="Leaderboard month" value={month} onChange={setMonth} />}
    >
      <ErrorNote error={r.error} />
      {r.data === null ? (
        r.error === null ? (
          <Loading what="the leaderboard" />
        ) : null
      ) : (
        <div className="table-scroll">
          <table className="table" aria-label="Leaderboard">
            <thead>
              <tr>
                <th>Who</th>
                <th>Won</th>
                <th>Deals</th>
                <th>Calls</th>
                <th>Meetings</th>
                <th>Tickets</th>
              </tr>
            </thead>
            <tbody>
              {r.data.rows.map((x, i) => (
                <tr key={x.userId}>
                  <td>
                    {i + 1}. {x.name}
                  </td>
                  <td>{money(x.wonCents, r.data?.currency ?? '')}</td>
                  <td>{x.dealsWon}</td>
                  <td>{x.calls}</td>
                  <td>{x.meetings}</td>
                  <td>{x.tickets}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(r.data?.unconverted ?? 0) > 0 ? (
        <p className="muted small" role="note">
          {count(r.data?.unconverted ?? 0, 'deal')} left out: no exchange rate yet.{' '}
          <a href="#/settings">Add rates in Settings</a>
        </p>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------- Reports: side by side, files, email

const changeText = (change: number | null) =>
  change === null ? 'new' : `${change > 0 ? '+' : ''}${String(change)}%`;

/** A report next to the same one for the period before. */
export function SideBySide({ result }: { result: ReportResult }) {
  if (result.before === undefined) return null;
  return (
    <div className="table-scroll">
      <table className="table" aria-label={`${result.title}, compared`}>
        <thead>
          <tr>
            <th />
            <th>This period</th>
            <th>The one before</th>
            <th>Change</th>
          </tr>
        </thead>
        <tbody>
          {result.rows.map((r) => (
            <tr key={r.key}>
              <td>{r.key}</td>
              <td>{r.text}</td>
              <td>{r.before?.text ?? '—'}</td>
              <td>{r.before === undefined ? '—' : changeText(r.before.change)}</td>
            </tr>
          ))}
          <tr>
            <th>Total</th>
            <th>{result.totalText}</th>
            <th>{result.before.totalText}</th>
            <th>{changeText(result.before.change)}</th>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** Saves a report as a spreadsheet or a PDF: one just built, or a saved one by its id. */
export function ReportFiles({
  name,
  of,
}: {
  name: string;
  of: { id: string } | { definition: object };
}) {
  const save = (format: 'csv' | 'pdf') =>
    downloadFrom(
      'exportReport',
      { ...of, format },
      `${name.replace(/[/\\:*?"<>|]/g, '-')}.${format}`,
    );
  return (
    <span className="row">
      <ActionButton label="Spreadsheet" run={() => save('csv')} />
      <ActionButton label="PDF" run={() => save('pdf')} />
    </span>
  );
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Saved reports that go to people on the team by email, on their own. */
export function ReportEmails({
  reports,
  can,
}: {
  reports: { id: string; name: string }[];
  can: Can;
}) {
  const list = useLoad<
    { id: string; reportName: string; when: string; people: string[]; nextAt: string }[]
  >('reportSchedules', {}, [reports.map((r) => r.id)]);
  const team = useTeam();
  const [adding, setAdding] = useState(false);
  const [people, setPeople] = useState<string[]>([]);
  return (
    <Card
      title="Reports by email"
      actions={
        can('addReportSchedule') && reports.length > 0 && !adding ? (
          <button
            type="button"
            onClick={() => {
              setPeople(team.meId === null ? [] : [team.meId]);
              setAdding(true);
            }}
          >
            Email a report
          </button>
        ) : undefined
      }
    >
      <ErrorNote error={list.error} />
      {list.data?.length === 0 && !adding ? (
        <Empty>
          {reports.length === 0
            ? 'Save a report first. Then SAM can email it to your team on the days you choose.'
            : 'None yet. SAM can email a saved report to your team on the days you choose.'}
        </Empty>
      ) : null}
      <ul className="list">
        {list.data?.map((s) => (
          <li key={s.id} className="row between">
            <span>
              <strong>{s.reportName}</strong> {s.when}, to{' '}
              {s.people.length === 0 ? 'nobody who can still sign in' : s.people.join(', ')}
              <br />
              <span className="muted small">Next one: {when(s.nextAt)}</span>
            </span>
            {can('deleteReportSchedule') ? (
              <ActionButton
                label={`Stop emailing ${s.reportName}`}
                run={() => call('deleteReportSchedule', { id: s.id })}
                done={list.reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {adding ? (
        <SpecForm
          specs={[
            {
              key: 'reportId',
              label: 'Report to send',
              type: 'select',
              required: true,
              options: reports.map((r) => ({ value: r.id, label: r.name })),
            },
            {
              key: 'every',
              label: 'How often',
              type: 'select',
              required: true,
              options: [
                { value: 'day', label: 'Every day' },
                { value: 'week', label: 'Every week' },
                { value: 'month', label: 'Every month' },
              ],
            },
            {
              key: 'weekday',
              label: 'Day of the week (if weekly)',
              type: 'select',
              required: true,
              options: WEEKDAYS.map((d, i) => ({ value: String(i), label: d })),
            },
            { key: 'dayOfMonth', label: 'Day of the month, 1 to 28 (if monthly)', type: 'number' },
            { key: 'at', label: 'At (business time, like 08:00)', required: true },
          ]}
          initial={{
            reportId: reports[0]?.id ?? '',
            every: 'week',
            weekday: '1',
            dayOfMonth: '1',
            at: '08:00',
          }}
          submit="Start emailing"
          onCancel={() => {
            setAdding(false);
          }}
          onSubmit={async (v) => {
            await call('addReportSchedule', {
              schedule: { ...v, weekday: Number(v.weekday), userIds: people },
            });
            setAdding(false);
            list.reload();
          }}
        >
          <fieldset className="filter-rules wide">
            <legend>Who gets it</legend>
            {team.members.map((m) => (
              <label key={m.id} className="check">
                <input
                  type="checkbox"
                  checked={people.includes(m.id)}
                  onChange={(e) => {
                    setPeople(
                      e.target.checked ? [...people, m.id] : people.filter((x) => x !== m.id),
                    );
                  }}
                />
                {m.name}
              </label>
            ))}
          </fieldset>
        </SpecForm>
      ) : null}
      <p className="muted small">
        Goes out from your own email address, once it is connected, and only to people on your team.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- What a customer has been worth

/** What a contact or company has paid so far. */
export function CustomerValueCard({ type, id }: { type: 'contact' | 'company'; id: string }) {
  const r = useLoad<
    {
      currency: string;
      paidCents: number;
      invoices: number;
      orders: number;
      firstPaidAt: string;
      lastPaidAt: string;
    }[]
  >('customerValue', { type, id });
  if (r.data === null || r.data.length === 0) return <ErrorNote error={r.error} />;
  return (
    <Card title="Worth so far">
      <ul className="list">
        {r.data.map((v) => (
          <li key={v.currency} className="row between">
            <Badge tone="good">{money(v.paidCents, v.currency)}</Badge>
            <span className="muted">
              paid on{' '}
              {[
                v.invoices === 0 ? '' : count(v.invoices, 'invoice'),
                v.orders === 0 ? '' : count(v.orders, 'shop order'),
              ]
                .filter((t) => t !== '')
                .join(' and ')}
              , from {day(v.firstPaidAt)} to {day(v.lastPaidAt)}
            </span>
          </li>
        ))}
      </ul>
      <p className="muted small">
        What they have really paid, less what went back to them. It is not a guess at what they will
        spend.
      </p>
    </Card>
  );
}
