import { useState } from 'react';
import { boxTime, call, downloadFrom, money, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';
import { dayAfter, hoursText, mondayOf } from './waitWords.js';

interface Entry {
  id: string;
  userName: string;
  inAt: string;
  outAt: string | null;
  breakMinutes: number;
  breakSince: string | null;
  workedMinutes: number;
  asked: { inAt: string; outAt: string; breakMinutes: number; reason: string } | null;
}
interface TeamHours {
  asked: Entry[];
  rows: {
    userId: string;
    name: string;
    regularMinutes: number;
    overtimeMinutes: number;
    commissionCents: number;
    mileageCents: number;
    tipsCents: number;
    open: number;
  }[];
  currency: string;
  overtime: { perDay: number | null; perWeek: number | null };
}

/** Clocking in and out, putting a time right, and what payroll needs. */
export function Clock({ can }: { can: (op: string) => boolean }) {
  const today = boxTime(new Date()).slice(0, 10);
  const [from, setFrom] = useState(() => mondayOf(today));
  const [to, setTo] = useState(() => dayAfter(mondayOf(today), 6));
  const [fixing, setFixing] = useState<Entry | 'new' | null>(null);
  const mine = useLoad<{ now: Entry | null; entries: Entry[] }>('myClock', { from, to });
  const action = useAction();
  const now = mine.data?.now ?? null;
  const press = (what: string) => {
    void action.run(() => call('punch', { what })).then(mine.reload);
  };
  const button = (label: string, what: string, main = false) => (
    <button
      type="button"
      className={main ? 'primary' : undefined}
      disabled={action.busy}
      onClick={() => {
        press(what);
      }}
    >
      {label}
    </button>
  );
  const e = fixing === 'new' ? null : fixing;
  return (
    <>
      <Header title="Clock in and out" />
      <SupportTabs current="clock" can={can} />
      <ErrorNote error={action.error ?? mine.error} />
      <Card title="Now">
        {mine.data === null ? (
          <Loading what="the clock" />
        ) : now === null ? (
          <p className="row">You are not working now. {button('Clock in', 'in', true)}</p>
        ) : (
          <p className="row">
            {now.breakSince === null
              ? `Working since ${when(now.inAt)}: ${hoursText(now.workedMinutes)}.`
              : `On a break since ${when(now.breakSince)}.`}
            {now.breakSince === null
              ? button('Take a break', 'break')
              : button('Back to work', 'back')}
            {button('Clock out', 'out', true)}
          </p>
        )}
      </Card>
      <div className="row">
        <Field label="First day">
          <input
            type="date"
            value={from}
            onChange={(x) => {
              if (x.target.value !== '') setFrom(x.target.value);
            }}
          />
        </Field>
        <Field label="Last day">
          <input
            type="date"
            value={to}
            onChange={(x) => {
              if (x.target.value !== '') setTo(x.target.value);
            }}
          />
        </Field>
      </div>
      <Card title="Your times">
        {mine.data === null || mine.data.entries.length === 0 ? (
          <Empty>No times in these days.</Empty>
        ) : (
          <ul className="list">
            {mine.data.entries.map((x) => (
              <li key={x.id} className="row between">
                <span>
                  {when(x.inAt)} to {x.outAt === null ? 'now' : when(x.outAt)}:{' '}
                  <strong>{hoursText(x.workedMinutes)}</strong>
                  <span className="muted">
                    {x.breakMinutes === 0 ? '' : ` ${String(x.breakMinutes)} minutes of break`}
                    {x.asked === null ? '' : ' · a change waits for a yes'}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setFixing(x);
                  }}
                >
                  Put right
                </button>
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={() => {
            setFixing('new');
          }}
        >
          Add a time I forgot
        </button>
      </Card>
      {fixing === null ? null : (
        <Card title={e === null ? 'Add a time you forgot' : 'Put a time right'}>
          <SpecForm
            key={e?.id ?? 'new'}
            specs={[
              { key: 'inAt', label: 'Started', type: 'datetime', required: true },
              { key: 'outAt', label: 'Stopped', type: 'datetime', required: true },
              { key: 'breakMinutes', label: 'Minutes of break', type: 'number' },
              { key: 'reason', label: 'What was wrong', required: true, wide: true },
            ]}
            initial={
              e === null
                ? { breakMinutes: '0' }
                : {
                    inAt: boxTime(e.inAt),
                    outAt: boxTime(e.outAt),
                    breakMinutes: String(e.breakMinutes),
                  }
            }
            submit="Ask for a yes"
            onCancel={() => {
              setFixing(null);
            }}
            onSubmit={async (v) => {
              await call('askClockChange', {
                change: { ...v, ...(e === null ? {} : { id: e.id }) },
              });
              setFixing(null);
              mine.reload();
            }}
          />
        </Card>
      )}
      {can('teamClock') ? <TeamHoursCard from={from} to={to} /> : null}
    </>
  );
}

function TeamHoursCard({ from, to }: { from: string; to: string }) {
  const all = useLoad<TeamHours>('teamClock', { from, to });
  const action = useAction();
  const d = all.data;
  if (d === null) return <ErrorNote error={all.error} />;
  return (
    <>
      {d.asked.length === 0 ? null : (
        <Card title="Changes that need your yes">
          <ul className="list">
            {d.asked.map((x) => (
              <li key={x.id} className="row between">
                <span>
                  <strong>{x.userName}</strong>{' '}
                  {x.asked === null
                    ? ''
                    : `${when(x.asked.inAt)} to ${when(x.asked.outAt)}, ${String(x.asked.breakMinutes)} minutes of break: ${x.asked.reason}`}
                  <div className="muted small">
                    {x.inAt === ''
                      ? 'Nothing was clocked.'
                      : `It was ${when(x.inAt)} to ${x.outAt === null ? 'now' : when(x.outAt)}.`}
                  </div>
                </span>
                <span className="row">
                  <ActionButton
                    label="Yes"
                    run={() => call('decideClockChange', { id: x.id, yes: true })}
                    done={all.reload}
                  />
                  <ActionButton
                    label="No"
                    run={() => call('decideClockChange', { id: x.id, yes: false })}
                    done={all.reload}
                  />
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card title="Hours for payroll">
        <ErrorNote error={action.error} />
        <table className="table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Hours</th>
              <th>Overtime</th>
              <th>Commission</th>
              <th>Mileage</th>
              <th>Tips</th>
            </tr>
          </thead>
          <tbody>
            {d.rows.map((r) => (
              <tr key={r.userId}>
                <td>
                  {r.name}
                  {r.open === 0 ? null : (
                    <div className="muted small">One time has no end yet and is left out.</div>
                  )}
                </td>
                <td>{hoursText(r.regularMinutes)}</td>
                <td>{hoursText(r.overtimeMinutes)}</td>
                <td>{money(r.commissionCents, d.currency)}</td>
                <td>{money(r.mileageCents, d.currency)}</td>
                <td>{money(r.tipsCents, d.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => {
            void action.run(() =>
              downloadFrom('payrollFile', { from, to }, `payroll-${from}-to-${to}.csv`),
            );
          }}
        >
          Download the payroll file
        </button>
        <p className="muted">
          Load this file into your payroll program. SAM adds up hours; it does not work out wages or
          tax.
        </p>
        <details>
          <summary>When is it overtime?</summary>
          <SpecForm
            key={JSON.stringify(d.overtime)}
            specs={[
              { key: 'perDay', label: 'After hours a day (empty: no rule)', type: 'number' },
              { key: 'perWeek', label: 'After hours a week (empty: no rule)', type: 'number' },
            ]}
            initial={{
              perDay: String(d.overtime.perDay ?? ''),
              perWeek: String(d.overtime.perWeek ?? ''),
            }}
            submit="Save the rule"
            onSubmit={async (v) => {
              await call('saveOvertimeRule', { rule: { perDay: null, perWeek: null, ...v } });
              all.reload();
            }}
          />
        </details>
      </Card>
    </>
  );
}
