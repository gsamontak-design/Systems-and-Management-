import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { SmallPictureInput } from '../smallPicture.js';
import { Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Span = { start: string; end: string } | null;
interface Hours {
  week: Span[] | null;
  daysOff: { id: string; from: string; until: string; note: string | null }[];
  photo: string | null;
}
const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const USUAL: Span[] = WEEK.map((_, i) =>
  i === 0 || i === 6 ? null : { start: '09:00', end: '17:00' },
);

/** When someone works, their days off, and the picture customers see when they choose them. */
export function WorkHoursCard({
  people,
  meId,
}: {
  people: { id: string; name: string }[];
  meId: string;
}) {
  const [userId, setUserId] = useState(meId);
  const hours = useLoad<Hours>('workHours', { userId });
  return (
    <Card title="Working hours and days off">
      {people.length < 2 ? null : (
        <Field label="Hours of">
          <select
            value={userId}
            onChange={(e) => {
              setUserId(e.target.value);
            }}
          >
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === meId ? `${p.name} (me)` : p.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <p className="muted">
        Bookings and visits are only planned when someone works. Without hours of their own, they
        work whenever the business is open.
      </p>
      <ErrorNote error={hours.error} />
      {hours.data === null ? (
        hours.error === null ? (
          <Loading what="working hours" />
        ) : null
      ) : (
        <Week
          key={`${userId} ${JSON.stringify(hours.data.week)}`}
          userId={userId}
          hours={hours.data}
          done={hours.reload}
        />
      )}
    </Card>
  );
}

function Week({ userId, hours, done }: { userId: string; hours: Hours; done: () => void }) {
  const [week, setWeek] = useState(hours.week);
  const action = useAction();
  const save = (next: Span[] | null) => {
    void action
      .run(() => call('setWorkWeek', { userId, week: next }))
      .then((ok) => {
        if (ok) done();
      });
  };
  const set = (i: number, span: Span) => {
    setWeek((old) => (old ?? USUAL).map((x, k) => (k === i ? span : x)));
  };
  return (
    <>
      <label className="check">
        <input
          type="checkbox"
          checked={week !== null}
          onChange={(e) => {
            setWeek(e.target.checked ? USUAL : null);
          }}
        />
        Has hours of their own
      </label>
      {week === null
        ? null
        : [1, 2, 3, 4, 5, 6, 0].map((i) => {
            const span = week[i] ?? null;
            const name = WEEK[i] ?? '';
            return (
              <div key={i} className="row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={span !== null}
                    onChange={(e) => {
                      set(i, e.target.checked ? { start: '09:00', end: '17:00' } : null);
                    }}
                  />
                  {name}
                </label>
                {span === null ? null : (
                  <>
                    <input
                      type="time"
                      aria-label={`${name} from`}
                      value={span.start}
                      onChange={(e) => {
                        set(i, { ...span, start: e.target.value });
                      }}
                    />
                    <input
                      type="time"
                      aria-label={`${name} until`}
                      value={span.end}
                      onChange={(e) => {
                        set(i, { ...span, end: e.target.value });
                      }}
                    />
                  </>
                )}
              </div>
            );
          })}
      {JSON.stringify(week) === JSON.stringify(hours.week) ? null : (
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => {
            save(week);
          }}
        >
          Save working hours
        </button>
      )}
      <ErrorNote error={action.error} />
      <h3>Days off</h3>
      <ul className="plain">
        {hours.daysOff.map((d) => (
          <li key={d.id} className="row">
            {d.from === d.until ? day(d.from) : `${day(d.from)} to ${day(d.until)}`}
            {d.note === null ? null : <span className="muted">{d.note}</span>}
            <ActionButton
              label="Remove day off"
              run={() => call('removeDayOff', { id: d.id })}
              done={done}
            />
          </li>
        ))}
      </ul>
      <SpecForm
        key={`off ${String(hours.daysOff.length)}`}
        specs={[
          { key: 'from', label: 'First day off', type: 'date', required: true },
          { key: 'until', label: 'Last day off (empty: one day)', type: 'date' },
          { key: 'note', label: 'What for (only the team sees it)' },
        ]}
        submit="Add days off"
        onSubmit={async (v) => {
          await call('addDayOff', { userId, days: { until: v.from, ...v } });
          done();
        }}
      />
      <SmallPictureInput
        label="Picture for customers, shown when they choose who to book"
        value={hours.photo}
        onChange={async (photo) => {
          await call('setPhoto', { userId, ...(photo === null ? {} : { photo }) });
          done();
        }}
      />
    </>
  );
}
