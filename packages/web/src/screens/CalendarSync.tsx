import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import type { OwnAccount } from './OwnAccounts.js';

type Can = (op: string) => boolean;

/** What a booking page can offer; one it already has stays in the list. */
export function useVideoChoices(now: 'calendar' | 'zoom' | null) {
  const can = useLoad<{ calendar: string | null; zoom: boolean }>('videoChoices');
  const c = can.data;
  return [
    ...(c?.calendar != null || now === 'calendar'
      ? [{ value: 'calendar', label: c?.calendar ?? 'From your calendar' }]
      : []),
    ...(c?.zoom === true || now === 'zoom' ? [{ value: 'zoom', label: 'Zoom' }] : []),
  ];
}

interface Ask {
  id: string;
  asks: 'moved' | 'deleted';
  title: string;
  people: string[];
  startsAt: string;
  newStart: string | null;
}

/** Bookings somebody moved or deleted in the calendar: a person says what should happen. */
export function CalendarAsksCard({ can, settled }: { can: Can; settled: () => void }) {
  const asks = useLoad<Ask[]>('calendarAsks');
  if (asks.data === null || asks.data.length === 0) return null;
  const done = () => {
    asks.reload();
    settled();
  };
  return (
    <Card title="Changed in your calendar">
      <p className="muted">
        Someone changed these in the calendar itself. Your customers have heard nothing yet.
      </p>
      <ul className="plain">
        {asks.data.map((a) => {
          const who = a.people.length === 0 ? '' : ` with ${a.people.join(', ')}`;
          const told = a.people.length === 0 ? '' : ' They get an email.';
          return (
            <li key={a.id}>
              <p>
                <strong>
                  {a.title}
                  {who}
                </strong>
                , {when(a.startsAt)}
                {a.newStart === null ? ', was deleted' : `, was moved to ${when(a.newStart)}`}.
              </p>
              {can('decideCalendarAsk') ? (
                <div className="row">
                  <ActionButton
                    label={a.newStart === null ? 'Cancel it' : 'Move it'}
                    confirm={
                      a.newStart === null
                        ? `Cancel ${a.title}${who}?${told}`
                        : `Move ${a.title}${who} to ${when(a.newStart)}?${told}`
                    }
                    run={() => call('decideCalendarAsk', { id: a.id, accept: true })}
                    done={done}
                  />
                  <ActionButton
                    label="Put it back in the calendar"
                    run={() => call('decideCalendarAsk', { id: a.id, accept: false })}
                    done={done}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

interface State {
  connected: boolean;
  name: string | null;
  account: string | null;
  details: string;
  checkedAt: string | null;
  problem: string | null;
  accounts: OwnAccount[];
}
const DETAILS = [
  { value: 'title', label: 'Only the kind of booking' },
  { value: 'name', label: 'Also the customer’s name' },
  { value: 'full', label: 'Name, email and what they wrote' },
];

function DetailsField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="What the calendar shows">
      <select
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        {DETAILS.map((d) => (
          <option key={d.value} value={d.value}>
            {d.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** The one calendar SAM writes bookings and events to. */
export function CalendarCard() {
  const state = useLoad<State>('calendarConnection');
  const [details, setDetails] = useState<string | null>(null);
  const { error, run } = useAction();
  const s = state.data;
  if (s === null) return <ErrorNote error={state.error} />;
  return (
    <Card title="Bookings in your own calendar">
      {s.connected ? (
        <>
          <p>
            <Badge tone="good">connected</Badge> {s.name}{' '}
            <span className="muted">({s.account})</span>
          </p>
          {s.problem === null ? null : <p className="error">{s.problem}</p>}
          <p className="muted">
            {s.checkedAt === null ? 'Not checked yet.' : `Last checked ${when(s.checkedAt)}.`} SAM
            looks every few minutes. What else is in this calendar keeps those times busy. If
            someone moves or deletes a booking there, SAM asks you before the customer hears of it.
          </p>
          <DetailsField
            value={details ?? s.details}
            onChange={(v) => {
              setDetails(v);
              void run(() => call('setCalendarDetails', { details: v })).then((ok) => {
                if (!ok) setDetails(null);
              });
            }}
          />
          <p className="muted small">Everyone who can open that calendar can read this.</p>
          <ErrorNote error={error} />
          <div className="row">
            <ActionButton
              label="Check the calendar now"
              run={() => call('checkCalendarNow')}
              done={state.reload}
            />
            <ActionButton
              label="Disconnect the calendar"
              confirm="Stop using this calendar? What SAM wrote in it stays there."
              run={() => call('disconnectCalendar')}
              done={state.reload}
            />
          </div>
        </>
      ) : (
        <ConnectCalendar accounts={s.accounts} saved={state.reload} />
      )}
    </Card>
  );
}

function ConnectCalendar({ accounts, saved }: { accounts: OwnAccount[]; saved: () => void }) {
  const [how, setHow] = useState('icloud');
  const [server, setServer] = useState('');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [list, setList] = useState<{ id: string; name: string }[] | null>(null);
  const [calendarId, setCalendarId] = useState('');
  const [details, setDetails] = useState('title');
  const { busy, error, run } = useAction();
  const typed = how === 'icloud' || how === 'other';
  const sign = typed
    ? { kind: 'caldav', server: how === 'icloud' ? 'caldav.icloud.com' : server, user, password }
    : { kind: 'own', accountId: how };
  const change = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setList(null);
  };
  return (
    <form
      className="form-grid"
      aria-label="Connect your calendar"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          if (list === null) {
            const found = await call<{ id: string; name: string }[]>('calendarChoices', { sign });
            setList(found);
            setCalendarId(found[0]?.id ?? '');
            return;
          }
          await call('saveCalendar', { sign, calendarId, details });
          saved();
        });
      }}
    >
      <p className="muted wide">
        SAM puts each booking and event in your calendar, and changes or removes it with the
        booking. For Google or Microsoft, first connect the account for “Calendar” under{' '}
        <a href="#/google-microsoft">Google and Microsoft</a>.
      </p>
      <Field label="Calendar">
        <select value={how} onChange={change(setHow)}>
          <option value="icloud">Apple iCloud</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.provider === 'google' ? 'Google' : 'Microsoft'}: {a.email}
            </option>
          ))}
          <option value="other">Another calendar server (CalDAV)</option>
        </select>
      </Field>
      {how === 'other' ? (
        <Field label="Address of the calendar server">
          <input
            required
            placeholder="https://dav.yourhost.com"
            value={server}
            onChange={change(setServer)}
          />
        </Field>
      ) : null}
      {typed ? (
        <>
          <Field label={how === 'icloud' ? 'Your Apple Account email' : 'User name'}>
            <input required value={user} onChange={change(setUser)} />
          </Field>
          <Field label="App password for the calendar">
            <input
              required
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={change(setPassword)}
            />
          </Field>
          {how === 'icloud' ? (
            <p className="muted small wide">
              Make one at account.apple.com, under Sign-In and Security, App-Specific Passwords.
            </p>
          ) : null}
        </>
      ) : null}
      {list === null ? null : (
        <>
          <Field label="Which one">
            <select
              value={calendarId}
              onChange={(e) => {
                setCalendarId(e.target.value);
              }}
            >
              {list.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <DetailsField value={details} onChange={setDetails} />
        </>
      )}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {list === null ? 'Show the calendars' : 'Use this calendar'}
        </button>
      </div>
    </form>
  );
}

const ZOOM_FIELDS = [
  { key: 'accountId', label: 'Zoom Account ID' },
  { key: 'clientId', label: 'Zoom Client ID' },
  { key: 'secret', label: 'Zoom Client secret' },
] as const;
const ZOOM_SCOPES =
  'meeting:write:meeting:admin, meeting:update:meeting:admin, meeting:delete:meeting:admin, meeting:read:list_meetings:admin, report:read:list_meeting_participants:admin, report:read:list_webinar_participants:admin';

/** The business's own Zoom app. */
export function ZoomCard() {
  const state = useLoad<{ zoom: boolean }>('calendarConnection');
  const [keys, setKeys] = useState({ accountId: '', clientId: '', secret: '' });
  const { busy, error, run } = useAction();
  if (state.data === null) return null;
  return (
    <Card title="Zoom">
      {state.data.zoom ? (
        <>
          <p>
            <Badge tone="good">connected</Badge> Choose Zoom on a booking page to give each booking
            its own meeting.
          </p>
          <ActionButton
            label="Disconnect Zoom"
            confirm="Disconnect Zoom? Meetings already made stay, but no longer follow a booking."
            run={() => call('removeZoom')}
            done={state.reload}
          />
        </>
      ) : (
        <form
          className="form-grid"
          aria-label="Connect Zoom"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => call('saveZoom', { keys })).then((ok) => {
              if (ok) state.reload();
            });
          }}
        >
          <details className="wide">
            <summary>How to make your own Zoom app</summary>
            <ol className="muted">
              <li>
                Open marketplace.zoom.us as the owner or an admin of your Zoom account, and choose
                “Develop”, “Build App”, “Server-to-Server OAuth App”.
              </li>
              <li>Under “Scopes”, add: {ZOOM_SCOPES}. The last two are only for who came.</li>
              <li>Activate the app, and copy its three keys here.</li>
            </ol>
            <p className="muted small">
              Meetings belong to the person who made the app. Zoom gives the list of who came with
              paid plans only. Its plans and prices can change.
            </p>
          </details>
          {ZOOM_FIELDS.map((f) => (
            <Field key={f.key} label={f.label}>
              <input
                required
                {...(f.key === 'secret' ? { type: 'password', autoComplete: 'new-password' } : {})}
                value={keys[f.key]}
                onChange={(e) => {
                  setKeys({ ...keys, [f.key]: e.target.value });
                }}
              />
            </Field>
          ))}
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Trying the keys…' : 'Connect Zoom'}
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}
