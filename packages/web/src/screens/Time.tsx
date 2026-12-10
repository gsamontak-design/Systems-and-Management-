import { useEffect, useState } from 'react';
import { call, day, money, type Page } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, go, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;

interface TimeEntry {
  id: string;
  userName: string;
  companyId: string | null;
  label: string;
  minutes: number;
  note: string | null;
  billable: boolean;
  workDate: string;
  prepaidMinutes: number;
  invoiceId: string | null;
  canChange?: boolean;
}

interface Timesheet {
  weekStart: string;
  days: { date: string; billableMinutes: number; otherMinutes: number }[];
  billableMinutes: number;
  otherMinutes: number;
  entries: TimeEntry[];
}

interface HourBalance {
  companyId: string;
  companyName: string;
  boughtMinutes: number;
  usedMinutes: number;
  leftMinutes: number;
  unbilledMinutes: number;
}

/** "1h 30m" (the twin of formatMinutes in core/service/time.ts). */
export function hm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${String(m)}m` : m === 0 ? `${String(h)}h` : `${String(h)}h ${String(m)}m`;
}

const status = (e: TimeEntry) =>
  e.invoiceId !== null
    ? 'Billed'
    : !e.billable
      ? 'Not billable'
      : e.prepaidMinutes >= e.minutes
        ? 'Prepaid'
        : 'Not billed yet';

/** "Log time" on a ticket or deal, with a small start/stop timer that fills in the minutes. */
export function TimeCard({
  ticketId,
  dealId,
  can,
}: {
  ticketId?: string;
  dealId?: string;
  can: Can;
}) {
  const filter = ticketId === undefined ? { dealId } : { ticketId };
  const list = useLoad<TimeEntry[]>('timeEntries', filter);
  const [hours, setHours] = useState('');
  const [minutes, setMinutes] = useState('');
  const [note, setNote] = useState('');
  const [billable, setBillable] = useState(true);
  const [started, setStarted] = useState<number | null>(null);
  const [, tick] = useState(0);
  const action = useAction();
  useEffect(() => {
    if (started === null) return;
    const t = setInterval(() => {
      tick((n) => n + 1);
    }, 1000);
    return () => {
      clearInterval(t);
    };
  }, [started]);
  const total = Math.round(Number(hours || 0) * 60 + Number(minutes || 0));
  const entries = list.data ?? [];
  return (
    <Card title="Time">
      {can('logTime') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('logTime', {
                  entry: {
                    ...filter,
                    minutes: total,
                    billable,
                    ...(note.trim() === '' ? {} : { note }),
                  },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setHours('');
                  setMinutes('');
                  setNote('');
                }
                list.reload();
              });
          }}
        >
          <Field label="Hours">
            <input
              type="number"
              min="0"
              step="1"
              value={hours}
              onChange={(e) => {
                setHours(e.target.value);
              }}
            />
          </Field>
          <Field label="Minutes">
            <input
              type="number"
              min="0"
              step="1"
              value={minutes}
              onChange={(e) => {
                setMinutes(e.target.value);
              }}
            />
          </Field>
          <Field label="What you did">
            <input
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={billable}
              onChange={(e) => {
                setBillable(e.target.checked);
              }}
            />
            Billable
          </label>
          <button
            type="button"
            onClick={() => {
              if (started === null) {
                setStarted(Date.now());
                return;
              }
              const worked = Math.max(1, Math.ceil((Date.now() - started) / 60_000));
              setHours(String(Math.floor(worked / 60)));
              setMinutes(String(worked % 60));
              setStarted(null);
            }}
          >
            {started === null
              ? 'Start timer'
              : `Stop timer (${hm(Math.floor((Date.now() - started) / 60_000))})`}
          </button>
          <button type="submit" className="primary" disabled={total < 1 || action.busy}>
            Log time
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? list.error} />
      {list.data !== null && entries.length === 0 ? <Empty>No time logged yet.</Empty> : null}
      {entries.length === 0 ? null : (
        <>
          <p className="muted small">Total {hm(entries.reduce((n, e) => n + e.minutes, 0))}</p>
          <ul className="list">
            {entries.map((e) => (
              <li key={e.id}>
                {hm(e.minutes)} · {e.userName} · {day(e.workDate)} · {status(e)}
                {e.note === null ? null : <span className="muted"> — {e.note}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const shift = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** The Time screen: my week's timesheet, then prepaid hours and unbilled time per company. */
export function Time({ can }: { can: Can }) {
  const [week, setWeek] = useState<string | undefined>(undefined);
  const sheet = useLoad<Timesheet>('timesheet', week === undefined ? {} : { day: week });
  const balances = useLoad<HourBalance[]>('hourBalances');
  const rate = useLoad<{ rateCents: number | null; currency: string }>('hourlyRate');
  const [adding, setAdding] = useState(false);
  const action = useAction();
  const reload = () => {
    sheet.reload();
    balances.reload();
  };
  const s = sheet.data;
  return (
    <>
      <Header title="Time" />
      <SupportTabs current="time" can={can} />
      <ErrorNote error={action.error ?? sheet.error ?? balances.error} />
      <Card
        title={s === null ? 'My week' : `My week from ${day(s.weekStart)}`}
        actions={
          s === null ? null : (
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  setWeek(shift(s.weekStart, -7));
                }}
              >
                Last week
              </button>
              <button
                type="button"
                onClick={() => {
                  setWeek(shift(s.weekStart, 7));
                }}
              >
                Next week
              </button>
            </div>
          )
        }
      >
        {s === null ? (
          <Loading what="your week" />
        ) : (
          <>
            <table className="table" aria-label="My week">
              <thead>
                <tr>
                  <th />
                  {s.days.map((d, i) => (
                    <th key={d.date}>
                      {WEEKDAYS[i]} {d.date.slice(8)}
                    </th>
                  ))}
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Billable</td>
                  {s.days.map((d) => (
                    <td key={d.date}>{d.billableMinutes === 0 ? '—' : hm(d.billableMinutes)}</td>
                  ))}
                  <td>
                    <strong>{hm(s.billableMinutes)}</strong>
                  </td>
                </tr>
                <tr>
                  <td>Not billable</td>
                  {s.days.map((d) => (
                    <td key={d.date}>{d.otherMinutes === 0 ? '—' : hm(d.otherMinutes)}</td>
                  ))}
                  <td>
                    <strong>{hm(s.otherMinutes)}</strong>
                  </td>
                </tr>
              </tbody>
            </table>
            {s.entries.length === 0 ? <Empty>No time logged this week.</Empty> : null}
            <ul className="list">
              {s.entries.map((e) => (
                <li key={e.id}>
                  {day(e.workDate)} · {hm(e.minutes)} · {e.label} · {status(e)}
                  {e.note === null ? null : <span className="muted"> — {e.note}</span>}{' '}
                  {e.canChange === true && e.invoiceId === null && can('deleteTimeEntry') ? (
                    <button
                      type="button"
                      className="link"
                      aria-label={`Delete time ${e.label}`}
                      onClick={() => {
                        void action.run(() => call('deleteTimeEntry', { id: e.id })).then(reload);
                      }}
                    >
                      Delete
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
      <Card
        title="Prepaid hours and unbilled time"
        actions={
          can('addPrepaidHours') ? (
            <button
              type="button"
              onClick={() => {
                setAdding(!adding);
              }}
            >
              Add prepaid hours
            </button>
          ) : null
        }
      >
        {adding ? (
          <AddHours
            onDone={() => {
              setAdding(false);
              balances.reload();
            }}
          />
        ) : null}
        {rate.data === null ? null : (
          <HourlyRate rate={rate.data} canSave={can('saveHourlyRate')} onSaved={rate.reload} />
        )}
        {balances.data === null ? (
          <Loading what="balances" />
        ) : balances.data.length === 0 ? (
          <Empty>No prepaid hours or unbilled time yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Prepaid hours left</th>
                <th>Unbilled time</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {balances.data.map((b) => (
                <tr key={b.companyId}>
                  <td>
                    <a href={`#/companies/${b.companyId}`}>{b.companyName}</a>
                  </td>
                  <td>
                    {b.boughtMinutes === 0
                      ? '—'
                      : `${hm(Math.max(b.leftMinutes, 0))} of ${hm(b.boughtMinutes)}`}
                  </td>
                  <td>{b.unbilledMinutes === 0 ? '—' : hm(b.unbilledMinutes)}</td>
                  <td>
                    {b.unbilledMinutes > 0 && can('billTime') ? (
                      <ActionButton
                        label="Bill unbilled time"
                        run={async () => {
                          const inv = await call<{ id: string }>('billTime', {
                            companyId: b.companyId,
                          });
                          go(`/money/${inv.id}`);
                        }}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

function HourlyRate({
  rate,
  canSave,
  onSaved,
}: {
  rate: { rateCents: number | null; currency: string };
  canSave: boolean;
  onSaved: () => void;
}) {
  const [value, setValue] = useState(rate.rateCents === null ? '' : String(rate.rateCents / 100));
  const action = useAction();
  if (!canSave) {
    return (
      <p className="muted">
        Hourly rate: {rate.rateCents === null ? 'not set' : money(rate.rateCents, rate.currency)}
      </p>
    );
  }
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        void action
          .run(() => call('saveHourlyRate', { rate: Number(value) }))
          .then((ok) => {
            if (ok) onSaved();
          });
      }}
    >
      <Field label={`Hourly rate (${rate.currency})`}>
        <input
          type="number"
          min="0"
          step="0.01"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
      </Field>
      <button type="submit" disabled={value === '' || action.busy}>
        Save rate
      </button>
      <ErrorNote error={action.error} />
    </form>
  );
}

function AddHours({ onDone }: { onDone: () => void }) {
  const companies = useLoad<Page<{ id: string; name: string }>>('companies', { limit: 500 });
  if (companies.data === null) return <Loading what="companies" />;
  return (
    <SpecForm
      initial={{ companyId: companies.data.items[0]?.id ?? '' }}
      submit="Add hours"
      specs={[
        {
          key: 'companyId',
          label: 'Company',
          type: 'select',
          required: true,
          options: companies.data.items.map((c) => ({ value: c.id, label: c.name })),
        },
        { key: 'hours', label: 'Hours bought', type: 'number', required: true },
        { key: 'startsOn', label: 'Starts on', type: 'date' },
        { key: 'expiresOn', label: 'Runs out on (optional)', type: 'date' },
        { key: 'note', label: 'Note' },
      ]}
      onSubmit={async (block) => {
        await call('addPrepaidHours', { block });
        onDone();
      }}
      onCancel={onDone}
    />
  );
}
