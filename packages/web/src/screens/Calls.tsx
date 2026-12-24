import { useState } from 'react';
import { ago, call, when, type Contact } from '../api.js';
import { ActionButton, Tabs } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  go,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { AddMissed, CallPanel, talkTime } from './CallCard.js';
import { CallSetup } from './CallSetup.js';
import { PhoneMenuScreen } from './PhoneMenu.js';

type Can = (op: string) => boolean;

function CallTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'calls', label: 'Calls to return' },
        { path: 'calls/lists', label: 'Call lists' },
        { path: 'calls/numbers', label: 'In numbers' },
        { path: 'calls/menu', label: 'Phone menu', show: can('phoneMenu') },
        { path: 'calls/setup', label: 'Set up' },
      ]}
    />
  );
}

/** Everything about phoning, one part at a time. */
export function Calls({ can, id }: { can: Can; id?: string | undefined }) {
  const listId = id?.startsWith('list-') === true ? id.slice(5) : undefined;
  return (
    <>
      <Header title="Calls" />
      <CallTabs
        current={id === undefined ? 'calls' : `calls/${listId === undefined ? id : 'lists'}`}
        can={can}
      />
      {id === undefined ? (
        <Missed can={can} />
      ) : listId !== undefined ? (
        <CallListPage key={listId} id={listId} can={can} />
      ) : id === 'lists' ? (
        <Lists can={can} />
      ) : id === 'numbers' ? (
        <ByPerson />
      ) : id === 'menu' ? (
        <PhoneMenuScreen />
      ) : (
        <CallSetup can={can} />
      )}
    </>
  );
}

/** core's MissedCall. */
interface MissedCall {
  id: string;
  contactId: string | null;
  name: string | null;
  number: string | null;
  source: 'typed' | 'email' | 'twilio';
  times: number;
  cameAt: string;
  lastAt: string;
  dueAt: string;
  noteId: string | null;
  message: string | null;
  remark: string | null;
  textedAt: string | null;
}
interface MissedView {
  waiting: MissedCall[];
  figures: { days: number; missed: number; calledBack: number; averageMinutes: number | null };
}

/** 90 as "1 h 30 min". */
function minutes(n: number): string {
  const whole = Math.round(n);
  const h = Math.floor(whole / 60);
  return h === 0 ? `${String(whole)} min` : `${String(h)} h ${String(whole % 60)} min`;
}

function Missed({ can }: { can: Can }) {
  const view = useLoad<MissedView>('missedCalls');
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  if (view.data === null) {
    return view.error === null ? <Loading what="calls" /> : <ErrorNote error={view.error} />;
  }
  const { waiting, figures: f } = view.data;
  return (
    <>
      <div className="kpis">
        {[
          ['Missed', String(f.missed)],
          ['Called back', String(f.calledBack)],
          ['Average wait', f.averageMinutes === null ? '—' : minutes(f.averageMinutes)],
        ].map(([label, value]) => (
          <div className="kpi" key={label}>
            <div className="kpi-label">{label}</div>
            <div className="kpi-value">{value}</div>
          </div>
        ))}
      </div>
      <p className="muted small">In the last {f.days} days.</p>
      <Card
        title="Waiting for a call back"
        actions={
          can('addMissedCall') ? (
            <button
              type="button"
              onClick={() => {
                setAdding(true);
              }}
            >
              Add a missed call
            </button>
          ) : undefined
        }
      >
        {adding ? (
          <AddMissed
            onDone={() => {
              setAdding(false);
              view.reload();
            }}
            onCancel={() => {
              setAdding(false);
            }}
          />
        ) : null}
        {waiting.length === 0 ? (
          <Empty>
            Nobody is waiting. Add a missed call here, or let SAM read your phone company’s emails
            about them under Set up.
          </Empty>
        ) : null}
        <ul className="list">
          {waiting.map((m) => {
            const who = m.name ?? m.number ?? 'A hidden number';
            return (
              <li key={m.id}>
                <div className="row between">
                  <span>
                    {m.contactId === null ? (
                      <strong>{who}</strong>
                    ) : (
                      <a href={`#/contacts/${m.contactId}`}>{who}</a>
                    )}{' '}
                    {m.name === null || m.number === null ? null : m.number}{' '}
                    <span className="muted small">
                      called {ago(m.cameAt)}
                      {m.times > 1 ? `, ${String(m.times)} times` : ''}
                    </span>{' '}
                    <Badge tone={Date.parse(m.dueAt) < Date.now() ? 'bad' : 'plain'}>
                      call back by {when(m.dueAt)}
                    </Badge>
                    {m.textedAt === null ? null : <Badge>text sent</Badge>}
                  </span>
                  <span className="row">
                    {m.contactId === null || m.number === null ? null : (
                      <button
                        type="button"
                        aria-label={`Call ${who} back`}
                        onClick={() => {
                          setOpen(open === m.id ? null : m.id);
                        }}
                      >
                        Call back
                      </button>
                    )}
                    {can('markCalledBack') ? (
                      <ActionButton
                        label="Done"
                        run={() => call('markCalledBack', { id: m.id })}
                        done={view.reload}
                      />
                    ) : null}
                  </span>
                </div>
                {m.message === null ? (
                  m.noteId === null ? null : (
                    <p className="muted small">
                      They left a message. <a href={`#/call-notes/${m.noteId}`}>Open it</a>
                    </p>
                  )
                ) : (
                  <p>
                    “{m.message.slice(0, 400)}”{' '}
                    <a href={`#/call-notes/${m.noteId ?? ''}`}>Open the message</a>
                  </p>
                )}
                {m.remark === null ? null : <p className="muted small">{m.remark}</p>}
                {open === m.id && m.contactId !== null ? (
                  <CallPanel contactId={m.contactId} can={can} onDone={view.reload} />
                ) : null}
              </li>
            );
          })}
        </ul>
      </Card>
    </>
  );
}

/** core's CallList. */
interface CallList {
  id: string;
  name: string;
  people: number;
  done: number;
  createdAt: string;
}

function Lists({ can }: { can: Can }) {
  const lists = useLoad<CallList[]>('callLists');
  const segments = useLoad<{ id: string; name: string }[]>(can('segments') ? 'segments' : null);
  const [name, setName] = useState('');
  const [segmentId, setSegmentId] = useState('');
  const { busy, error, run } = useAction();
  return (
    <>
      <p className="muted">
        Call a list of people one after another. Every call starts with your own click. People who
        asked not to be called, or for whom it is too early or late, are left out.
      </p>
      {can('makeCallList') ? (
        <Card title="New call list">
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const made = await call<CallList>('makeCallList', { list: { name, segmentId } });
                go(`/calls/list-${made.id}`);
              });
            }}
          >
            <Field label="Name of the call list">
              <input
                required
                maxLength={100}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                }}
              />
            </Field>
            <Field label="Who is on it">
              <select
                required
                value={segmentId}
                onChange={(e) => {
                  setSegmentId(e.target.value);
                }}
              >
                <option value="">Choose one of your lists</option>
                {(segments.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
            <ErrorNote error={error ?? segments.error} />
            <div className="row">
              <button type="submit" className="primary" disabled={busy}>
                Start this list
              </button>
              <a href="#/lists">Make a list of contacts first</a>
            </div>
          </form>
        </Card>
      ) : null}
      <Card title="Your call lists">
        <ErrorNote error={lists.error} />
        {lists.data?.length === 0 ? <Empty>No call lists yet.</Empty> : null}
        <ul className="list">
          {(lists.data ?? []).map((l) => (
            <li key={l.id} className="row between">
              <span>
                <a href={`#/calls/list-${l.id}`}>{l.name}</a>{' '}
                <span className="muted small">
                  {l.done} of {l.people} done
                </span>
              </span>
              {can('deleteCallList') ? (
                <ActionButton
                  label="Delete"
                  confirm={`Delete the call list “${l.name}”? The people and their calls stay.`}
                  run={() => call('deleteCallList', { id: l.id })}
                  done={lists.reload}
                />
              ) : null}
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

interface NextCall {
  list: CallList;
  next: { contact: Contact; clock: string; clockKnown: boolean } | null;
  left: { contactId: string; name: string; reason: string; later: boolean }[];
}

function CallListPage({ id, can }: { id: string; can: Can }) {
  const view = useLoad<NextCall>('nextOnCallList', { id });
  if (view.data === null) {
    return view.error === null ? <Loading what="the list" /> : <ErrorNote error={view.error} />;
  }
  const { list, next, left } = view.data;
  const c = next?.contact;
  const name =
    [c?.firstName, c?.lastName].filter((x) => x != null).join(' ') || (c?.email ?? c?.phone ?? '');
  return (
    <>
      <p>
        <a href="#/calls/lists">All call lists</a> · <strong>{list.name}</strong>, {list.done} of{' '}
        {list.people} done
      </p>
      {next === null || c === undefined ? (
        <Card title="Nobody left to call now">
          <Empty>
            {left.some((l) => l.later)
              ? 'Some people below can be called later.'
              : 'You are through this list.'}
          </Empty>
        </Card>
      ) : (
        <Card
          title={`Next: ${name}`}
          actions={
            can('skipOnCallList') ? (
              <ActionButton
                label="Skip"
                run={() => call('skipOnCallList', { id, contactId: c.id })}
                done={view.reload}
              />
            ) : undefined
          }
        >
          <p className="muted small">
            <a href={`#/contacts/${c.id}`}>Open the contact</a> ·{' '}
            {next.clockKnown
              ? `It is ${next.clock} where they are.`
              : `It is ${next.clock} here. SAM does not know what time it is where they are.`}
          </p>
          <CallPanel key={c.id} contactId={c.id} can={can} listId={id} onDone={view.reload} />
        </Card>
      )}
      {left.length === 0 ? null : (
        <Card title="Left out">
          <ul className="list">
            {left.map((l) => (
              <li key={l.contactId}>
                <a href={`#/contacts/${l.contactId}`}>{l.name}</a>{' '}
                <span className="muted">— {l.reason}</span> {l.later ? <Badge>later</Badge> : null}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

function ByPerson() {
  const view = useLoad<
    {
      userId: string | null;
      name: string;
      calls: number;
      questions: number;
      ourSeconds: number | null;
      theirSeconds: number | null;
      topics: { topic: string; count: number }[];
    }[]
  >('callNumbersByPerson');
  if (view.data === null) {
    return view.error === null ? <Loading what="numbers" /> : <ErrorNote error={view.error} />;
  }
  return (
    <Card title="Calls of the last 30 days, per person">
      <p className="muted small">
        Counted from calls that are written down. These are counts, not marks: SAM does not judge
        how good a call was. Choose the words to count under Set up.
      </p>
      {view.data.length === 0 ? (
        <Empty>No call is written down yet. Record or type one under Call notes.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Person</th>
                <th>Calls</th>
                <th>Spoke</th>
                <th>Others spoke</th>
                <th>Questions</th>
                <th>Words you count</th>
              </tr>
            </thead>
            <tbody>
              {view.data.map((p) => (
                <tr key={p.userId ?? ''}>
                  <td>{p.name}</td>
                  <td>{p.calls}</td>
                  <td>{p.ourSeconds === null ? 'Not known' : talkTime(p.ourSeconds)}</td>
                  <td>{p.theirSeconds === null ? 'Not known' : talkTime(p.theirSeconds)}</td>
                  <td>{p.questions}</td>
                  <td>{p.topics.map((t) => `${t.topic} ${String(t.count)}`).join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
