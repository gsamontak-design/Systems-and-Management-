import { useState } from 'react';
import { call, day, when } from '../api.js';
import { ActionButton, SpecField } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

/** core's PhoneMenu. */
interface Ring {
  phones: string[];
  together: boolean;
}
interface Menu {
  greeting: string;
  useHours: boolean;
  closed: string;
  options: { key: string; label: string; ring: Ring }[];
  otherwise: Ring;
  ask: string;
  ai?: { when: 'first' | 'nobody'; pageId: string | null; money: number };
}
interface State {
  menu: Menu;
  live: { at: string; until: string; changed: boolean } | null;
}
interface Preview {
  number: string;
  now: string;
  steps: string[];
  seen: string;
}

/** What callers to the business number hear and whose phone rings. */
export function PhoneMenuScreen() {
  const view = useLoad<State>('phoneMenu');
  const phone = useLoad<{ settings: { twilio: object | null } }>('phone');
  if (view.data === null || phone.data === null) {
    const error = view.error ?? phone.error;
    return error === null ? <Loading what="phone menu" /> : <ErrorNote error={error} />;
  }
  const ready = phone.data.settings.twilio !== null;
  return (
    <>
      <p className="notice">
        This is a menu with fixed steps: callers press keys, phones ring, and they can leave a
        message. SAM fetches the messages, writes them down on this Mac and makes a task of each. If
        a day and time to meet is in it, you find a booking to approve. You can also let the AI on
        this Mac talk with callers, below.
      </p>
      {ready ? null : (
        <p>
          The menu needs a Twilio number, which costs money. You can write it now and choose the
          number later under <a href="#/calls/setup">Set up</a>.
        </p>
      )}
      <MenuForm state={view.data} saved={view.reload} />
      {ready ? <Live state={view.data} changed={view.reload} /> : null}
      <AiCalls />
    </>
  );
}

const lines = (text: string) =>
  text
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter((p) => p !== '');

function RingFields({
  label,
  ring,
  onChange,
}: {
  label: string;
  ring: Ring;
  onChange: (r: Ring) => void;
}) {
  // What is typed stays as it is typed; the numbers are read from it.
  const [text, setText] = useState(ring.phones.join('\n'));
  return (
    <>
      <Field label={`${label} (one number on each line; empty: take a message)`}>
        <textarea
          rows={2}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            onChange({ ...ring, phones: lines(e.target.value) });
          }}
        />
      </Field>
      <Field label={`${label}: how`}>
        <select
          value={ring.together ? 'all' : 'one'}
          onChange={(e) => {
            onChange({ ...ring, together: e.target.value === 'all' });
          }}
        >
          <option value="one">One after another</option>
          <option value="all">All at once</option>
        </select>
      </Field>
    </>
  );
}

function MenuForm({ state, saved }: { state: State; saved: () => void }) {
  const [menu, setMenu] = useState(state.menu);
  const [ok, setOk] = useState(false);
  const { busy, error, run } = useAction();
  const set = (patch: Partial<Menu>) => {
    setMenu((m) => ({ ...m, ...patch }));
  };
  const text = (key: 'greeting' | 'closed' | 'ask', label: string) => (
    <SpecField
      spec={{ key, label, type: 'textarea', required: true }}
      value={menu[key]}
      onChange={(v) => {
        set({ [key]: String(v) });
      }}
    />
  );
  return (
    <Card title="What callers hear">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          setOk(false);
          void run(() => call('savePhoneMenu', { menu })).then((done) => {
            if (!done) return;
            setOk(true);
            saved();
          });
        }}
      >
        {text('greeting', 'Greeting')}
        <SpecField
          spec={{
            key: 'useHours',
            label: 'Outside the business hours in Settings, only take messages',
            type: 'checkbox',
          }}
          value={menu.useHours}
          onChange={(v) => {
            set({ useHours: v === true });
          }}
        />
        {menu.useHours ? text('closed', 'Said when you are closed') : null}
        {menu.options.map((o, i) => {
          const change = (patch: Partial<Menu['options'][number]>) => {
            set({ options: menu.options.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
          };
          return (
            <fieldset key={o.key} className="wide">
              <legend>Press {o.key}</legend>
              <div className="form-grid">
                <Field label={`Press ${o.key} for`}>
                  <input
                    required
                    maxLength={60}
                    placeholder="Sales"
                    value={o.label}
                    onChange={(e) => {
                      change({ label: e.target.value });
                    }}
                  />
                </Field>
                <RingFields
                  label={`Phones for ${o.key}`}
                  ring={o.ring}
                  onChange={(ring) => {
                    change({ ring });
                  }}
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  set({ options: menu.options.filter((_, j) => j !== i) });
                }}
              >
                Take {o.key} away
              </button>
            </fieldset>
          );
        })}
        {menu.options.length < 9 ? (
          <div className="wide">
            <button
              type="button"
              onClick={() => {
                const key = '123456789'
                  .split('')
                  .find((k) => menu.options.every((o) => o.key !== k));
                if (key === undefined) return;
                const added = { key, label: '', ring: { phones: [], together: false } };
                set({
                  options: [...menu.options, added].sort((a, b) => a.key.localeCompare(b.key)),
                });
              }}
            >
              Add a choice
            </button>
          </div>
        ) : null}
        <RingFields
          label={menu.options.length === 0 ? 'Phones that ring' : 'Phones when nothing is pressed'}
          ring={menu.otherwise}
          onChange={(otherwise) => {
            set({ otherwise });
          }}
        />
        {text('ask', 'Said when nobody answers, before the message')}
        <AiFields
          ai={menu.ai}
          onChange={(ai) => {
            setMenu(({ ai: _old, ...rest }) => (ai === undefined ? rest : { ...rest, ai }));
          }}
        />
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save the menu
          </button>
          {ok ? <span role="status">Saved. Callers do not hear it yet.</span> : null}
        </div>
      </form>
    </Card>
  );
}

function AiFields({ ai, onChange }: { ai: Menu['ai']; onChange: (ai: Menu['ai']) => void }) {
  const pages = useLoad<{ id: string; title: string; active: boolean }[]>('bookingPages');
  const standard = { when: 'nobody', pageId: null, money: 5 } as const;
  return (
    <fieldset className="wide">
      <legend>The AI answers the phone</legend>
      <p className="muted">
        It says at once that it is an AI, answers only from your published help articles, offers
        free times and takes a message for everything else. Twilio hears the caller and turns it
        into text, so that part leaves this Mac. The AI itself stays on it, and only answers while
        SAM is open.
      </p>
      <div className="form-grid">
        <Field label="When the AI takes a call">
          <select
            value={ai?.when ?? ''}
            onChange={(e) => {
              const when = e.target.value;
              onChange(
                when === 'first' || when === 'nobody' ? { ...(ai ?? standard), when } : undefined,
              );
            }}
          >
            <option value="">Never</option>
            <option value="nobody">When nobody answers, or you are closed</option>
            <option value="first">Every call, before phones ring</option>
          </select>
        </Field>
        {ai === undefined ? null : (
          <>
            <Field label="Booking page it offers times from">
              <select
                value={ai.pageId ?? ''}
                onChange={(e) => {
                  onChange({ ...ai, pageId: e.target.value === '' ? null : e.target.value });
                }}
              >
                <option value="">None, take a message</option>
                {(pages.data ?? [])
                  .filter((p) => p.active || p.id === ai.pageId)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="Most it may cost in a day, in US dollars">
              <input
                type="number"
                required
                min={0.5}
                max={500}
                step={0.5}
                value={ai.money}
                onChange={(e) => {
                  onChange({ ...ai, money: Number(e.target.value) });
                }}
              />
            </Field>
          </>
        )}
      </div>
    </fieldset>
  );
}

interface AiCall {
  sid: string;
  contactId: string | null;
  name: string | null;
  number: string | null;
  startedAt: string;
  answers: number;
  outcome: 'answered' | 'booked' | 'person' | 'message' | 'ended' | null;
  noteId: string | null;
}
const ENDED: Record<string, string> = {
  answered: 'Got an answer',
  booked: 'Booked a time',
  person: 'Passed to your team',
  message: 'Left for your team',
  ended: 'Ended by the caller',
};

/** The calls the AI took; nothing shows before the first one. */
function AiCalls() {
  const view = useLoad<{ today: number; calls: AiCall[] }>('aiCalls');
  if (view.data === null || view.data.calls.length === 0) return null;
  return (
    <Card title="Calls the AI took">
      <p className="muted">
        About ${view.data.today.toFixed(2)} today, by SAM’s count. What was said is in the call
        notes.
      </p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>How it ended</th>
              <th>Words</th>
            </tr>
          </thead>
          <tbody>
            {view.data.calls.map((c) => (
              <tr key={c.sid}>
                <td>{when(c.startedAt)}</td>
                <td>
                  {c.contactId === null ? (
                    (c.number ?? 'Number not shown')
                  ) : (
                    <a href={`#/contacts/${c.contactId}`}>{c.name ?? c.number}</a>
                  )}
                </td>
                <td>{ENDED[c.outcome ?? ''] ?? 'Hung up'}</td>
                <td>{c.noteId === null ? '' : <a href={`#/call-notes/${c.noteId}`}>Read</a>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Live({ state, changed }: { state: State; changed: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const { busy, error, run } = useAction();
  const { live } = state;
  return (
    <Card
      title="Putting it in use"
      actions={live === null ? <Badge>not in use</Badge> : <Badge tone="good">in use</Badge>}
    >
      {live === null ? null : (
        <p>
          In use since {when(live.at)}. Your opening hours and closed days are in it until{' '}
          {day(live.until)}; put it in use again before then.
        </p>
      )}
      {live?.changed === true ? (
        <p className="notice">
          The menu, your opening hours or your closed days have changed since. Callers still hear
          the old one until you put it in use again.
        </p>
      ) : null}
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setPreview(await call<Preview>('previewPhoneMenu'));
            });
          }}
        >
          Show me what will change
        </button>
        {live === null ? null : (
          <ActionButton
            label="Put the old setting back"
            confirm="Put the setting back that your number had before SAM’s menu?"
            run={() => call('restorePhoneNumber')}
            done={() => {
              setPreview(null);
              changed();
            }}
          />
        )}
      </div>
      {preview === null ? null : (
        <>
          <h3>For calls to {preview.number}</h3>
          <p>Now they go to: {preview.now}</p>
          <p>From then on:</p>
          <ol>
            {preview.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="muted">
            SAM makes this menu in your own Twilio account and points the number to it. Twilio
            charges for the calls and may charge for the menu.
          </p>
          <ActionButton
            primary
            label="Yes, put it in use"
            run={() => call('publishPhoneMenu', { seen: preview.seen })}
            done={() => {
              setPreview(null);
              changed();
            }}
          />
        </>
      )}
    </Card>
  );
}
