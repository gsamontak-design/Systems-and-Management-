import { useState } from 'react';
import { boxTime, call, day as dayWords } from '../api.js';
import { locale } from '../language.js';
import { ActionButton, SpecForm } from '../kit.js';
import { useTeam } from '../owners.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';
import { dayAfter, mondayOf } from './waitWords.js';

type Can = (op: string) => boolean;
interface Item {
  kind: 'booking' | 'visit' | 'blocked' | 'off' | 'shift';
  id: string;
  userId: string | null;
  day: string;
  from: number | null;
  until: number | null;
  title: string;
  clash: boolean;
}
interface Week {
  days: string[];
  people: { id: string; name: string }[];
  items: Item[];
}
const WORDS: Record<Item['kind'], string> = {
  booking: 'Booking',
  visit: 'Visit',
  blocked: 'Blocked',
  off: 'Day off',
  shift: 'Shift',
};
const time = (m: number | null) =>
  m === null
    ? ''
    : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
const weekday = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }); // prettier-ignore

/** Everybody's bookings, visits, shifts and time off next to each other; drag to move or give. */
export function TeamWeekPage({ can }: { can: Can }) {
  const team = useTeam();
  const [from, setFrom] = useState(() => mondayOf(boxTime(new Date()).slice(0, 10)));
  const [days, setDays] = useState(7);
  const [moving, setMoving] = useState<Item | null>(null);
  const week = useLoad<Week>('teamWeek', { from, days });
  const action = useAction();
  const w = week.data;
  const move = (item: Item, userId: string | null, day: string, at?: number) => {
    setMoving(null);
    void action
      .run(() =>
        call('moveOnWeek', {
          move: {
            kind: item.kind,
            id: item.id,
            userId,
            day,
            ...(at === undefined ? {} : { from: at }),
          },
        }),
      )
      .then(week.reload);
  };
  const rows = [...(w?.people ?? []), { id: null, name: 'Nobody yet' }];
  const step = days === 1 ? 1 : 7;
  return (
    <>
      <Header title="The team’s week">
        <button
          type="button"
          onClick={() => {
            setFrom(dayAfter(from, -step));
          }}
        >
          Earlier
        </button>
        <input
          type="date"
          aria-label="From day"
          value={from}
          onChange={(e) => {
            if (e.target.value !== '')
              setFrom(days === 1 ? e.target.value : mondayOf(e.target.value));
          }}
        />
        <button
          type="button"
          onClick={() => {
            setFrom(dayAfter(from, step));
          }}
        >
          Later
        </button>
        <select
          aria-label="Show"
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
          }}
        >
          <option value={7}>Week</option>
          <option value={1}>Day</option>
        </select>
      </Header>
      <SupportTabs current="team-week" can={can} />
      <ErrorNote error={action.error ?? week.error} />
      {w === null ? (
        <Loading what="the week" />
      ) : (
        <div className="team-week">
          <table className="table">
            <thead>
              <tr>
                <th>Day</th>
                {rows.map((p) => (
                  <th key={p.id}>{p.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {w.days.map((day) => (
                <tr key={day}>
                  <th scope="row">{weekday(day)}</th>
                  {rows.map((p) => (
                    <td
                      key={p.id}
                      onDragOver={(e) => {
                        e.preventDefault();
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const item = w.items.find(
                          (i) => i.id === e.dataTransfer.getData('text/plain'),
                        );
                        if (item !== undefined) move(item, p.id, day);
                      }}
                    >
                      {w.items
                        .filter((i) => i.day === day && i.userId === p.id)
                        .sort((a, b) => (a.from ?? -1) - (b.from ?? -1))
                        .map((i) => {
                          const movable = (i.kind === 'visit' || i.kind === 'booking') && can('moveOnWeek'); // prettier-ignore
                          const text = `${time(i.from)}${i.until === null ? '' : ` to ${time(i.until)}`} ${i.title}`;
                          return (
                            <div
                              key={`${i.kind} ${i.id}`}
                              className={`week-item ${i.kind}`}
                              draggable={movable}
                              onDragStart={(e) => {
                                e.dataTransfer.setData('text/plain', i.id);
                              }}
                            >
                              {movable ? (
                                <button
                                  type="button"
                                  className="link"
                                  onClick={() => {
                                    setMoving(i);
                                  }}
                                >
                                  {text}
                                </button>
                              ) : (
                                text
                              )}
                              {i.clash ? <Badge tone="bad">Clash</Badge> : null}
                              <span className="muted small"> {WORDS[i.kind]}</span>
                            </div>
                          );
                        })}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {can('moveOnWeek') ? (
        <p className="muted">
          Drag a visit or booking to another day or person, or press it. Both people are told.
        </p>
      ) : null}
      {moving === null ? null : (
        <Card title={`Move: ${moving.title}`}>
          <SpecForm
            key={moving.id}
            specs={[
              {
                key: 'userId',
                label: 'Who does it',
                type: 'select',
                options: team.members.map((m) => ({ value: m.id, label: m.name })),
              },
              { key: 'day', label: 'Move to day', type: 'date', required: true },
              { key: 'at', label: 'At', placeholder: '09:30' },
            ]}
            initial={{ userId: moving.userId ?? '', day: moving.day, at: time(moving.from) }}
            submit="Move it"
            onCancel={() => {
              setMoving(null);
            }}
            onSubmit={(v) => {
              const at = typeof v.at === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(v.at) : null;
              move(
                moving,
                typeof v.userId === 'string' ? v.userId : null,
                String(v.day),
                at === null ? undefined : Number(at[1]) * 60 + Number(at[2]),
              );
              return Promise.resolve();
            }}
          />
          <a href={`#/${moving.kind === 'visit' ? `visits/${moving.id}` : 'bookings'}`}>Open it</a>
        </Card>
      )}
    </>
  );
}

interface Shift {
  id: string;
  userId: string;
  userName: string;
  day: string;
  start: string;
  end: string;
  note: string | null;
}
interface Request {
  id: string;
  userName: string;
  kind: 'give' | 'off';
  shift: Shift | null;
  toUserName: string | null;
  from: string | null;
  until: string | null;
  note: string | null;
}

/** Who works when, week by week; bookings and visits follow it. */
export function Shifts({ can }: { can: Can }) {
  const team = useTeam();
  const [week, setWeek] = useState(() => mondayOf(boxTime(new Date()).slice(0, 10)));
  const all = useLoad<{ shifts: Shift[]; requests: Request[] }>('shifts', { week });
  const d = all.data;
  const people = team.members.map((m) => ({ value: m.id, label: m.name }));
  const mine = d?.shifts.filter((s) => s.userId === team.meId) ?? [];
  const words = (s: Shift) => `${weekday(s.day)}, ${s.start} to ${s.end}`;
  return (
    <>
      <Header title="Shifts">
        <button
          type="button"
          onClick={() => {
            setWeek(dayAfter(week, -7));
          }}
        >
          Week before
        </button>
        <span>Week of {dayWords(week)}</span>
        <button
          type="button"
          onClick={() => {
            setWeek(dayAfter(week, 7));
          }}
        >
          Week after
        </button>
      </Header>
      <SupportTabs current="shifts" can={can} />
      <p className="muted">
        In a week with shifts, customers can book someone only during them. In other weeks SAM goes
        by their usual working hours.
      </p>
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="shifts" />
      ) : (
        <>
          {d.shifts.length === 0 ? (
            <Empty>No shifts planned this week.</Empty>
          ) : (
            <ul className="list" aria-label="Shifts of the week">
              {d.shifts.map((s) => (
                <li key={s.id} className="row between">
                  <span>
                    <strong>{s.userName}</strong> {words(s)}
                    {s.note === null ? null : <span className="muted"> {s.note}</span>}
                  </span>
                  {can('removeShift') ? (
                    <ActionButton
                      label="Take off"
                      run={() => call('removeShift', { id: s.id })}
                      done={all.reload}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {can('addShift') ? (
            <Card title="Add a shift">
              <SpecForm
                key={`${week} ${String(d.shifts.length)}`}
                specs={[
                  {
                    key: 'userId',
                    label: 'Who works',
                    type: 'select',
                    options: people,
                    required: true,
                  },
                  { key: 'day', label: 'Day', type: 'date', required: true },
                  { key: 'start', label: 'From', required: true, placeholder: '09:00' },
                  { key: 'end', label: 'Until', required: true, placeholder: '17:00' },
                  { key: 'note', label: 'Note' },
                ]}
                initial={{ userId: team.meId ?? '', day: week, start: '09:00', end: '17:00' }}
                submit="Add shift"
                onSubmit={async (shift) => {
                  await call('addShift', { shift });
                  all.reload();
                }}
              />
              <ActionButton
                label="Copy the week before"
                run={() => call('copyLastWeek', { week })}
                done={all.reload}
              />
            </Card>
          ) : null}
          {d.requests.length === 0 ? null : (
            <Card title="Asked for">
              <ul className="list">
                {d.requests.map((r) => (
                  <li key={r.id} className="row between">
                    <span>
                      <strong>{r.userName}</strong>{' '}
                      {r.kind === 'off'
                        ? `asks for time off from ${dayWords(r.from)} to ${dayWords(r.until)}`
                        : `wants to give ${r.toUserName ?? 'someone'} the shift on ${r.shift === null ? '' : words(r.shift)}`}
                      {r.note === null ? null : <span className="muted"> {r.note}</span>}
                    </span>
                    {can('decideShiftRequest') ? (
                      <span className="row">
                        <ActionButton
                          label="Yes"
                          run={() => call('decideShiftRequest', { id: r.id, yes: true })}
                          done={all.reload}
                        />
                        <ActionButton
                          label="No"
                          run={() => call('decideShiftRequest', { id: r.id, yes: false })}
                          done={all.reload}
                        />
                      </span>
                    ) : (
                      <span className="muted">Waiting for a yes</span>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {can('askShiftChange') ? (
            <Card title="Ask for a change">
              {mine.length === 0 ? null : (
                <SpecForm
                  key={`give ${week}`}
                  specs={[
                    {
                      key: 'shiftId',
                      label: 'Your shift',
                      type: 'select',
                      required: true,
                      options: mine.map((s) => ({ value: s.id, label: words(s) })),
                    },
                    {
                      key: 'toUserId',
                      label: 'Who takes it',
                      type: 'select',
                      required: true,
                      options: people.filter((p) => p.value !== team.meId),
                    },
                  ]}
                  initial={{
                    shiftId: mine[0]?.id ?? '',
                    toUserId: people.find((p) => p.value !== team.meId)?.value ?? '',
                  }}
                  submit="Ask to swap"
                  onSubmit={async (v) => {
                    await call('askShiftChange', { request: { kind: 'give', ...v } });
                    all.reload();
                  }}
                />
              )}
              <SpecForm
                key={`off ${String(d.requests.length)}`}
                specs={[
                  { key: 'from', label: 'First day off', type: 'date', required: true },
                  { key: 'until', label: 'Last day off', type: 'date', required: true },
                  { key: 'note', label: 'Reason' },
                ]}
                submit="Ask for time off"
                onSubmit={async (v) => {
                  await call('askShiftChange', { request: { kind: 'off', ...v } });
                  all.reload();
                }}
              />
            </Card>
          ) : null}
        </>
      )}
    </>
  );
}
