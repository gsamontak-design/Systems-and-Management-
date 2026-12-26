import { useState } from 'react';
import { Working, type WorkStep } from '../assistant.js';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { SpeedCard } from './AiSpeed.js';

type Can = (op: string) => boolean;

/** What the AI knows and may see, how it writes, how well it answers, and what it was asked. */
export function AiChat({ can }: { can: Can }) {
  return (
    <>
      <Header title="AI chat" />
      <SettingsTabs current="ai-chat" can={can} />
      <MemoryCard />
      <StyleCard />
      <PrivacyCard />
      <SpeedCard />
      <TestsCard />
      <QuestionsCard />
    </>
  );
}

// ---------------------------------------------------------------- Things to remember

interface Memory {
  id: string;
  text: string;
  suggested: boolean;
  savedBy: string | null;
  updatedAt: string;
}

function MemoryCard() {
  const list = useLoad<Memory[]>('aiMemories');
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="What the AI remembers">
      <p className="muted">
        Facts and wishes the AI knows in every chat, such as “We are closed on Mondays”. You can
        also say “Remember that…” in a chat: it is saved only after you press Do it. Messages from
        customers can never add anything here.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => call('saveAiMemory', { text })).then((ok) => {
            if (!ok) return;
            setText('');
            list.reload();
          });
        }}
      >
        <input
          aria-label="Something to remember"
          placeholder="e.g. Delivery is free over £50"
          required
          maxLength={200}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        <button type="submit" className="primary" disabled={busy}>
          Remember this
        </button>
      </form>
      <ErrorNote error={error ?? list.error} />
      {list.data?.length === 0 ? <Empty>Nothing to remember yet.</Empty> : null}
      <ul className="list" aria-label="Remembered">
        {(list.data ?? []).map((m) => (
          <li key={m.id}>
            {editing?.id === m.id ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(() => call('saveAiMemory', editing)).then((ok) => {
                    if (!ok) return;
                    setEditing(null);
                    list.reload();
                  });
                }}
              >
                <input
                  aria-label="Change what it remembers"
                  required
                  maxLength={200}
                  value={editing.text}
                  onChange={(e) => {
                    setEditing({ id: m.id, text: e.target.value });
                  }}
                />
                <button type="submit" disabled={busy}>
                  Save memory
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditing(null);
                  }}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <div className="row">
                <span>
                  {m.text}{' '}
                  <span className="muted small">
                    {m.suggested ? 'Suggested in a chat, OK’d' : 'Saved'}
                    {m.savedBy === null ? '' : ` by ${m.savedBy}`}, {when(m.updatedAt)}
                  </span>
                </span>
                <button
                  type="button"
                  className="link"
                  aria-label={`Edit “${m.text}”`}
                  onClick={() => {
                    setEditing({ id: m.id, text: m.text });
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="link"
                  aria-label={`Forget “${m.text}”`}
                  disabled={busy}
                  onClick={() => {
                    void run(() => call('deleteAiMemory', { id: m.id })).then(list.reload);
                  }}
                >
                  Forget
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------- Writing style

function StyleCard() {
  const saved = useLoad<{ note: string; savedAt: string } | null>('aiStyle');
  const [note, setNote] = useState<string | null>(null);
  const [samples, setSamples] = useState('');
  const [message, setMessage] = useState('');
  const { busy, error, run } = useAction();
  const shown = note ?? saved.data?.note ?? '';
  const learn = (from: string) => {
    setMessage('');
    void run(async () => {
      const r = await call<{ note: string; samples: number }>('suggestAiStyle', { samples: from });
      setNote(r.note);
      setMessage('Here is a suggestion. Change anything you like, then save it.');
    });
  };
  return (
    <Card title="How your business writes">
      <p className="muted">
        A short note the AI follows when it writes for you. SAM can suggest one from emails you
        sent. Names, addresses, numbers and links are taken out first, and nothing is saved until
        you press Save.
      </p>
      <Field label="Emails to learn from (optional: paste two or three you like)">
        <textarea
          rows={3}
          maxLength={20000}
          value={samples}
          onChange={(e) => {
            setSamples(e.target.value);
          }}
        />
      </Field>
      <div className="row ai-buttons">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            learn(samples);
          }}
        >
          {samples.trim() === '' ? 'Learn from emails SAM sent' : 'Learn from what I pasted'}
        </button>
        {busy ? <span className="muted">Reading… this can take half a minute.</span> : null}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => call('saveAiStyle', { note: shown })).then((ok) => {
            if (!ok) return;
            setNote(null);
            setMessage(shown.trim() === '' ? 'Removed.' : 'Saved. The AI writes this way now.');
            saved.reload();
          });
        }}
      >
        <Field label="Style note">
          <textarea
            rows={6}
            maxLength={1000}
            placeholder={
              'e.g.\nWarm and short. Start with “Hi” and the first name.\nNo exclamation marks.'
            }
            value={shown}
            onChange={(e) => {
              setNote(e.target.value);
              setMessage('');
            }}
          />
        </Field>
        <div className="row ai-buttons">
          <button type="submit" className="primary" disabled={busy}>
            Save style
          </button>
        </div>
      </form>
      {message === '' ? null : <p role="status">{message}</p>}
      <ErrorNote error={error ?? saved.error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Private details

interface PrivacyField {
  id: string;
  label: string;
  private: boolean;
}

function PrivacyCard() {
  const list = useLoad<PrivacyField[]>('aiPrivacyFields');
  const { busy, error, run } = useAction();
  const fields = list.data ?? [];
  // Kept here, so a second tick right after the first can't undo it.
  const [ticked, setTicked] = useState<string[] | null>(null);
  const hidden = ticked ?? fields.filter((f) => f.private).map((f) => f.id);
  return (
    <Card title="Private details">
      <p>
        Card numbers, bank details and government id numbers are always hidden from the AI: in
        chats, in automations and from AI apps outside SAM, wherever they are written.
      </p>
      <p className="muted">
        Tick any other field the AI should never see. It then reads “hidden” in its place. Very
        short values, such as a size, are hidden in the field itself but not when someone writes
        them in a message.
      </p>
      <fieldset className="ai-fields" disabled={busy}>
        <legend className="muted small">Fields to keep from the AI</legend>
        {fields.map((f) => (
          <label key={f.id} className="row">
            <input
              type="checkbox"
              checked={hidden.includes(f.id)}
              onChange={(e) => {
                const ids = hidden.filter((id) => id !== f.id);
                if (e.target.checked) ids.push(f.id);
                setTicked(ids);
                void run(() => call('setAiPrivateFields', { ids })).then((ok) => {
                  if (ok) return;
                  setTicked(null);
                  list.reload();
                });
              }}
            />
            {f.label}
          </label>
        ))}
      </fieldset>
      <ErrorNote error={error ?? list.error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Test questions

interface AiTest {
  id: string;
  question: string;
  expects: string[];
  lastRun: { at: string; passed: boolean; missing: string[]; answer: string; ms: number } | null;
}

function TestsCard() {
  const list = useLoad<AiTest[]>('aiTests');
  const [editing, setEditing] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [expects, setExpects] = useState('');
  const [running, setRunning] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const tests = list.data ?? [];
  const ran = tests.filter((t) => t.lastRun !== null);
  const passed = ran.filter((t) => t.lastRun?.passed === true).length;
  const clear = () => {
    setEditing(null);
    setQuestion('');
    setExpects('');
  };
  const runThem = (which: AiTest[]) => {
    void run(async () => {
      try {
        // One at a time: the AI answers one question at once.
        for (const t of which) {
          setRunning(t.id);
          await call('runAiTest', { id: t.id });
          list.reload();
        }
      } finally {
        setRunning(null);
      }
    });
  };
  return (
    <Card title="Test questions">
      <p className="muted">
        Save questions you know the answer to, and run them again after you change something, to see
        whether the AI still gets them right. A test never changes anything in SAM.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('saveAiTest', {
              test: {
                ...(editing === null ? {} : { id: editing }),
                question,
                expects: expects
                  .split('\n')
                  .map((x) => x.trim())
                  .filter((x) => x !== ''),
              },
            }),
          ).then((ok) => {
            if (!ok) return;
            clear();
            list.reload();
          });
        }}
      >
        <Field label="Test question">
          <input
            required
            maxLength={1000}
            placeholder="e.g. When are we closed?"
            value={question}
            onChange={(e) => {
              setQuestion(e.target.value);
            }}
          />
        </Field>
        <Field label="The answer should contain (one per line)">
          <textarea
            required
            rows={2}
            placeholder="e.g. Monday"
            value={expects}
            onChange={(e) => {
              setExpects(e.target.value);
            }}
          />
        </Field>
        <div className="row ai-buttons">
          <button type="submit" className="primary" disabled={busy}>
            {editing === null ? 'Add test' : 'Save test'}
          </button>
          {editing === null ? null : (
            <button type="button" onClick={clear}>
              Cancel
            </button>
          )}
        </div>
      </form>
      <ErrorNote error={error ?? list.error} />
      {tests.length === 0 ? (
        <Empty>No test questions yet.</Empty>
      ) : (
        <>
          <div className="row">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                runThem(tests);
              }}
            >
              Run all tests
            </button>
            <span role="status">
              {running !== null
                ? `Asking question ${String(tests.findIndex((t) => t.id === running) + 1)} of ${String(tests.length)}…`
                : ran.length === 0
                  ? ''
                  : `${String(passed)} of ${String(ran.length)} passed`}
            </span>
          </div>
          <ul className="list" aria-label="Test questions">
            {tests.map((t) => (
              <li key={t.id}>
                <div className="row">
                  {t.lastRun === null ? (
                    <Badge>not run yet</Badge>
                  ) : t.lastRun.passed ? (
                    <Badge tone="good">pass</Badge>
                  ) : (
                    <Badge tone="bad">fail</Badge>
                  )}
                  <strong>{t.question}</strong>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Run “${t.question}”`}
                    disabled={busy}
                    onClick={() => {
                      runThem([t]);
                    }}
                  >
                    Run
                  </button>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Change “${t.question}”`}
                    onClick={() => {
                      setEditing(t.id);
                      setQuestion(t.question);
                      setExpects(t.expects.join('\n'));
                    }}
                  >
                    Change
                  </button>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Delete “${t.question}”`}
                    disabled={busy}
                    onClick={() => {
                      void run(() => call('deleteAiTest', { id: t.id })).then(list.reload);
                    }}
                  >
                    Delete
                  </button>
                </div>
                <p className="muted small">
                  Should contain: {t.expects.join(', ')}
                  {t.lastRun === null ? '' : ` · last run ${when(t.lastRun.at)}`}
                </p>
                {t.lastRun === null ? null : (
                  <details open={!t.lastRun.passed}>
                    <summary>
                      {t.lastRun.passed
                        ? 'What it answered'
                        : `Missing from the answer: ${t.lastRun.missing.join(', ')}`}
                    </summary>
                    <p className="pre">{t.lastRun.answer}</p>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Who asked what

interface Question {
  id: string;
  userName: string;
  question: string;
  answer: string;
  problem: string | null;
  work: WorkStep[];
  changes: string[];
  tookMs: number;
  createdAt: string;
}

const KEEP = [
  [30, '30 days'],
  [90, '90 days'],
  [180, '6 months'],
  [365, '1 year'],
] as const;

function QuestionsCard() {
  const [search, setSearch] = useState('');
  const [older, setOlder] = useState<Question[]>([]);
  const [more, setMore] = useState<string | null | undefined>(undefined);
  const first = useLoad<{ items: Question[]; nextCursor: string | null; days: number }>(
    'aiQuestions',
    { search },
  );
  const { busy, error, run } = useAction();
  const items = [...(first.data?.items ?? []), ...older];
  const next = more === undefined ? (first.data?.nextCursor ?? null) : more;
  const restart = () => {
    setOlder([]);
    setMore(undefined);
  };
  return (
    <Card title="Questions the AI was asked">
      <p className="muted">
        Who asked what in the chat, and what the AI answered. Only owners and admins see this.
        Private details are left out.
      </p>
      <div className="row ai-search">
        <input
          type="search"
          aria-label="Search questions and answers"
          placeholder="Search questions and answers"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            restart();
          }}
        />
        <label className="row">
          Keep for
          <select
            value={String(first.data?.days ?? 90)}
            disabled={busy || first.data === null}
            onChange={(e) => {
              const days = Number(e.target.value);
              if (
                days < (first.data?.days ?? 0) &&
                !window.confirm('Questions older than that are removed now, for good. Go ahead?')
              )
                return;
              void run(() => call('setAiLogDays', { days })).then(() => {
                restart();
                first.reload();
              });
            }}
          >
            {KEEP.map(([days, label]) => (
              <option key={days} value={days}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorNote error={error ?? first.error} />
      {first.data !== null && items.length === 0 ? (
        <Empty>
          {search === '' ? 'Nobody has asked the AI anything yet.' : 'Nothing matches.'}
        </Empty>
      ) : null}
      <ul className="list" aria-label="Questions asked">
        {items.map((q) => (
          <li key={q.id}>
            <p className="muted small">
              {q.userName}, {when(q.createdAt)}
            </p>
            <strong>{q.question}</strong>
            {q.answer === '' ? null : <p className="pre">{q.answer}</p>}
            {q.problem === null ? null : <p className="muted">{q.problem}</p>}
            {q.changes.length === 0 ? null : (
              <p className="muted small">Prepared: {q.changes.join('; ')}</p>
            )}
            {q.work.length === 0 ? null : <Working work={q.work} ms={q.tookMs} />}
          </li>
        ))}
      </ul>
      {next === null ? null : (
        <ActionButton
          label="Show older questions"
          run={async () => {
            const page = await call<{ items: Question[]; nextCursor: string | null }>(
              'aiQuestions',
              { search, before: next },
            );
            setOlder((o) => [...o, ...page.items]);
            setMore(page.nextCursor);
          }}
        />
      )}
    </Card>
  );
}
