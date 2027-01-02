import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton, Tabs } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;

// ---------------------------------------------------------------- The morning list

interface Line {
  line: string;
  kind: string;
  title: string;
  why: string;
  path: string;
  button: { label: string; op?: string; args?: Record<string, unknown>; confirm?: string };
}

/** At most seven lines, what matters most first. */
export function MorningList({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<Line[]>(can('morningList') ? 'morningList' : null);
  if (data === null) return <ErrorNote error={error} />;
  const mark = (l: Line, useful: boolean) =>
    call('markMorning', { mark: { line: l.line, kind: l.kind, useful } });
  return (
    <Card title="What matters most now">
      {data.length === 0 ? <Empty>Nothing is waiting for you.</Empty> : null}
      <ul className="list">
        {data.map((l) => {
          const { op, args, confirm, label } = l.button;
          return (
            <li key={l.line} className="row between">
              <span>
                <a href={`#/${l.path}`}>{l.title}</a>
                <div className="muted small">{l.why}</div>
              </span>
              <span className="row">
                {op !== undefined && can(op) ? (
                  <ActionButton
                    label={label}
                    {...(confirm === undefined ? {} : { confirm })}
                    run={async () => {
                      await call(op, args ?? {});
                      await mark(l, true);
                    }}
                    done={reload}
                  />
                ) : (
                  <ActionButton
                    label={op === undefined ? label : 'Open'}
                    run={async () => {
                      await mark(l, true);
                      window.location.hash = `#/${l.path}`;
                    }}
                  />
                )}
                <ActionButton label="Not useful" run={() => mark(l, false)} done={reload} />
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------- Tasks, promises, our ways

export function TaskTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'tasks', label: 'Tasks' },
        { path: 'promises', label: 'Promises', show: can('promises') },
        { path: 'our-ways', label: 'How we do things here', show: can('ourWays') },
      ]}
    />
  );
}

interface Promised {
  id: string;
  by: 'us' | 'them';
  contactId: string;
  contactName: string;
  record: string;
  sentence: string;
  what: string;
  saidAt: string;
  dueOn: string | null;
  status: 'asked' | 'open' | 'kept';
  closedBy: string | null;
  late: boolean;
}

export function Promises({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<{ open: Promised[]; kept: Promised[] }>('promises');
  return (
    <>
      <Header title="Promises" />
      <TaskTabs current="promises" can={can} />
      <p>
        SAM looks for promises in emails, texts and chats. What you promised becomes a task when you
        say yes, and is ticked off when the quote, invoice or file goes out.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="promises" />
      ) : (
        <>
          {(['us', 'them'] as const).map((by) => {
            const mine = data.open.filter((p) => p.by === by);
            return (
              <Card key={by} title={by === 'us' ? 'You promised' : 'Promised to you'}>
                {mine.length === 0 ? <Empty>Nothing open.</Empty> : null}
                <ul className="list">
                  {mine.map((p) => (
                    <OnePromise key={p.id} p={p} can={can} reload={reload} />
                  ))}
                </ul>
              </Card>
            );
          })}
          {data.kept.length === 0 ? null : (
            <Card title="Kept lately">
              <ul className="list">
                {data.kept.map((p) => (
                  <li key={p.id}>
                    “{p.sentence}”
                    <div className="muted small">
                      {p.by === 'us' ? `To ${p.contactName}` : p.contactName}. {p.closedBy}
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </>
  );
}

function OnePromise({ p, can, reload }: { p: Promised; can: Can; reload: () => void }) {
  const [dueOn, setDueOn] = useState(p.dueOn ?? '');
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const edit = can('closePromise');
  const mail = p.record.startsWith('inbox/') && can('replyToMail') ? p.record.slice(6) : null;
  return (
    <li>
      <div className="row between">
        <span>
          <a href={`#/${p.record}`}>“{p.sentence}”</a>{' '}
          {p.late ? <Badge tone="warn">late</Badge> : null}
          <div className="muted small">
            <a href={`#/contacts/${p.contactId}`}>{p.contactName}</a>, {when(p.saidAt)}
            {p.status === 'open' && p.dueOn !== null ? `, for ${p.dueOn}` : ''}
          </div>
        </span>
        {!edit ? null : p.status === 'asked' ? (
          <span className="row">
            <input
              type="date"
              aria-label="Day"
              value={dueOn}
              onChange={(e) => {
                setDueOn(e.target.value);
              }}
            />
            <ActionButton
              primary
              label={p.by === 'us' ? 'Yes, make a task' : 'Yes, remind me'}
              run={() => call('keepPromise', { id: p.id, ...(dueOn === '' ? {} : { dueOn }) })}
              done={reload}
            />
            <ActionButton
              label="No promise"
              run={() => call('closePromise', { id: p.id, kept: false })}
              done={reload}
            />
          </span>
        ) : (
          <span className="row">
            {p.by === 'them' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    setNote(await call<string>('promiseNote', { id: p.id }));
                  });
                }}
              >
                Write a friendly note
              </button>
            ) : null}
            <ActionButton
              label="Done"
              run={() => call('closePromise', { id: p.id, kept: true })}
              done={reload}
            />
          </span>
        )}
      </div>
      {note === null ? null : (
        <>
          <Field label="Your note">
            <textarea
              rows={9}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </Field>
          {mail === null ? (
            <p className="muted small">
              Copy it, and send it on <a href={`#/${p.record}`}>the page where they wrote</a>.
            </p>
          ) : (
            <ActionButton
              primary
              label="Send it as an answer"
              run={() => call('replyToMail', { id: mail, reply: { body: note } })}
              done={() => {
                setNote(null);
              }}
            />
          )}
        </>
      )}
      <ErrorNote error={error} />
    </li>
  );
}

interface Way {
  id: string;
  name: string;
  steps: string[];
}
interface Draft {
  id?: string;
  name: string;
  steps: string;
}

export function OurWays({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<{
    ways: Way[];
    repeated: { name: string; times: number }[];
  }>('ourWays');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const { busy, error: failed, run } = useAction();
  const edit = can('saveOurWay');
  return (
    <>
      <Header title="How we do things here">
        {edit ? (
          <button
            type="button"
            onClick={() => {
              setDraft({ name: '', steps: '' });
            }}
          >
            Write steps
          </button>
        ) : null}
      </Header>
      <TaskTabs current="our-ways" can={can} />
      <ErrorNote error={error ?? failed} />
      {done === null ? null : <p role="status">{done}</p>}
      {draft === null ? null : (
        <Card title={draft.id === undefined ? 'New steps' : 'Change the steps'}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await call('saveOurWay', {
                  ...(draft.id === undefined ? {} : { id: draft.id }),
                  way: {
                    name: draft.name,
                    steps: draft.steps.split('\n').filter((s) => s.trim() !== ''),
                  },
                });
                setDraft(null);
                reload();
              });
            }}
          >
            <Field label="The work">
              <input
                required
                maxLength={100}
                value={draft.name}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                }}
              />
            </Field>
            <Field label="Steps, one on each line">
              <textarea
                rows={8}
                required
                value={draft.steps}
                onChange={(e) => {
                  setDraft({ ...draft, steps: e.target.value });
                }}
              />
            </Field>
            <div className="row">
              <button type="submit" className="primary" disabled={busy}>
                Save the steps
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </Card>
      )}
      {data === null ? (
        <Loading what="the steps" />
      ) : (
        <>
          {!edit || data.repeated.length === 0 ? null : (
            <Card title="You do this often">
              <ul className="list">
                {data.repeated.map((r) => (
                  <li key={r.name} className="row between">
                    <span>
                      {r.name}
                      <div className="muted small">{r.times} times in the last year</div>
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void run(async () => {
                          const d = await call<{ name: string; steps: string[] }>('draftOurWay', {
                            name: r.name,
                          });
                          setDraft({ name: d.name, steps: d.steps.join('\n') });
                        });
                      }}
                    >
                      Draft the steps
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {data.ways.length === 0 ? (
            <Card title="Written down">
              <Empty>Nothing yet. Start with the work a new person asks about most.</Empty>
            </Card>
          ) : null}
          {data.ways.map((w) => (
            <Card key={w.id} title={w.name}>
              <ol>
                {w.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
              {edit ? (
                <div className="row">
                  <ActionButton
                    label="Make a task of it"
                    run={() => call('useOurWay', { id: w.id })}
                    done={() => {
                      setDone(`“${w.name}” is in your tasks, with its steps.`);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setDraft({ id: w.id, name: w.name, steps: w.steps.join('\n') });
                    }}
                  >
                    Change
                  </button>
                  <ActionButton
                    label="Delete"
                    confirm={`Delete the steps of “${w.name}”?`}
                    run={() => call('deleteOurWay', { id: w.id })}
                    done={reload}
                  />
                </div>
              ) : null}
            </Card>
          ))}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Night work

interface Settings {
  on: boolean;
  from: number;
  to: number;
  jobs: string[];
}
interface NightView {
  settings: Settings;
  jobs: { key: string; label: string }[];
  waits: 'off' | 'day' | 'people' | 'battery' | null;
  last: { night: string; read: number; found: number } | null;
  toRead: number;
  findings: { id: string; kind: string; title: string; proof: string; path: string }[];
}
const WAITS = {
  off: 'Night work is off.',
  day: 'It starts tonight.',
  people: 'It waits: somebody is working.',
  battery: 'It waits: this Mac is not plugged in.',
};
const HOURS = Array.from({ length: 24 }, (_, i) => i);

export function NightWork({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<NightView>('nightWork');
  const { busy, error: failed, run } = useAction();
  const save = (patch: Partial<Settings>) => {
    if (data === null) return;
    void run(async () => {
      await call('saveNight', { settings: { ...data.settings, ...patch } });
      reload();
    });
  };
  const s = data?.settings;
  return (
    <>
      <Header title="Night work" />
      <SettingsTabs current="night" can={can} />
      <p>
        While nobody works and the Mac is plugged in, SAM does the jobs you pick. It notes what it
        finds and where. It never sends or changes anything without your yes.
      </p>
      <ErrorNote error={error ?? failed} />
      {data === null || s === undefined ? (
        <Loading what="night work" />
      ) : (
        <>
          <Card title="When and what">
            <label className="check">
              <input
                type="checkbox"
                checked={s.on}
                disabled={busy}
                onChange={(e) => {
                  save({ on: e.target.checked });
                }}
              />{' '}
              Work at night
            </label>
            <div className="form-grid">
              {(['from', 'to'] as const).map((k) => (
                <Field key={k} label={k === 'from' ? 'From' : 'Until'}>
                  <select
                    value={s[k]}
                    disabled={busy}
                    onChange={(e) => {
                      save({ [k]: Number(e.target.value) });
                    }}
                  >
                    {HOURS.map((h) => (
                      <option key={h} value={h}>
                        {String(h).padStart(2, '0')}:00
                      </option>
                    ))}
                  </select>
                </Field>
              ))}
            </div>
            {data.jobs.map((j) => (
              <label key={j.key} className="check">
                <input
                  type="checkbox"
                  checked={s.jobs.includes(j.key)}
                  disabled={busy}
                  onChange={(e) => {
                    save({
                      jobs: e.target.checked
                        ? [...s.jobs, j.key]
                        : s.jobs.filter((x) => x !== j.key),
                    });
                  }}
                />{' '}
                {j.label}
              </label>
            ))}
            <p className="muted">
              {data.waits === null ? 'It works now.' : WAITS[data.waits]}{' '}
              {data.last === null
                ? ''
                : `In the night of ${data.last.night} it read ${String(data.last.read)} customers and found ${String(data.last.found)} things. `}
              {data.toRead === 0 ? '' : `${String(data.toRead)} customers are still to read.`}
            </p>
            <p className="muted small">
              A Mac that sleeps does no night work. Keep it awake in{' '}
              <a href="#/settings">Settings</a>.
            </p>
          </Card>
          <Card title="What it found">
            {data.findings.length === 0 ? <Empty>Nothing yet.</Empty> : null}
            <ul className="list">
              {data.findings.map((f) => (
                <li key={f.id} className="row between">
                  <span>
                    <a href={`#/${f.path}`}>{f.title}</a>
                    <div className="muted small pre">{f.proof}</div>
                  </span>
                  <ActionButton
                    label="Put away"
                    run={() => call('putAwayFinding', { id: f.id })}
                    done={reload}
                  />
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </>
  );
}
