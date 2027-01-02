import { useEffect, useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Mark = 'same' | 'better' | 'worse' | 'wrong';
interface Topic {
  topic: string;
  answers: number;
  marked: number;
  good: number;
  wrong: number;
  suggest: boolean;
  on: boolean;
}
interface Item {
  id: string;
  askedAt: string;
  question: string;
  realAnswer: string;
  answer: string | null;
  sources: string[];
  topic: string | null;
  mark: Mark | null;
}
interface View {
  run: { from: string; to: string; startedAt: string } | null;
  outdated: boolean;
  waiting: number;
  left: number;
  only: boolean;
  topics: Topic[];
  items: Item[];
}
const MARKS: [Mark, string][] = [
  ['same', 'As good'],
  ['better', 'Better'],
  ['worse', 'Worse'],
  ['wrong', 'Wrong'],
];
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** The AI answers your own past questions, next to what you really answered. */
export function Rehearsal({ can }: { can: (op: string) => boolean }) {
  const { data, error, reload } = useLoad<View>('rehearsal');
  const waiting = data?.waiting ?? 0;
  useEffect(() => {
    if (waiting === 0) return;
    const t = setInterval(reload, 5000);
    return () => {
      clearInterval(t);
    };
  }, [waiting, reload]);
  return (
    <>
      <Header title="Rehearsal" />
      <SettingsTabs current="rehearsal" can={can} />
      <p>
        Before the AI answers customers, let it practise on questions you already answered. It does
        not see your answers, and nothing it writes here is ever sent.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="the rehearsal" />
      ) : (
        <>
          <Start view={data} reload={reload} />
          {data.topics.length === 0 && !data.only ? null : <Topics view={data} reload={reload} />}
          {data.items.map((i) =>
            i.answer === null ? null : <Answer key={i.id} item={i} reload={reload} />,
          )}
        </>
      )}
    </>
  );
}

function Start({ view, reload }: { view: View; reload: () => void }) {
  const [from, setFrom] = useState(day(90));
  const [to, setTo] = useState(day(0));
  const [most, setMost] = useState(30);
  const { busy, error, run } = useAction();
  const done = view.items.length - view.waiting;
  return (
    <Card title={view.run === null ? 'Start' : 'Practise again'}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await call('startRehearsal', { from, to, most });
            reload();
          });
        }}
      >
        <Field label="Questions from">
          <input
            type="date"
            required
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
            }}
          />
        </Field>
        <Field label="Up to">
          <input
            type="date"
            required
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
            }}
          />
        </Field>
        <Field label="How many">
          <select
            value={most}
            onChange={(e) => {
              setMost(Number(e.target.value));
            }}
          >
            {[30, 100, 200].map((n) => (
              <option key={n} value={n}>
                The newest {n}
              </option>
            ))}
          </select>
        </Field>
        <button type="submit" className="primary" disabled={busy}>
          Start the rehearsal
        </button>
      </form>
      <ErrorNote error={error} />
      {view.waiting > 0 ? (
        <p className="row" role="status">
          {done} of {view.items.length} answered. You can go on working.
          <ActionButton label="Stop here" run={() => call('stopRehearsal')} done={reload} />
        </p>
      ) : null}
      {view.outdated && view.waiting === 0 ? (
        <p className="row">
          An article or the AI changed since. SAM asks everything again by itself soon.
          <ActionButton label="Ask again now" run={() => call('retestRehearsal')} done={reload} />
        </p>
      ) : null}
    </Card>
  );
}

function Topics({ view, reload }: { view: View; reload: () => void }) {
  const { busy, error, run } = useAction();
  const on = view.topics.filter((t) => t.on).map((t) => t.topic);
  const save = (topics: { only: boolean; on: string[] }) => {
    void run(async () => {
      await call('saveAiTopics', { topics });
      reload();
    });
  };
  return (
    <Card title="What the AI may answer by itself">
      <label className="check">
        <input
          type="checkbox"
          checked={view.only}
          disabled={busy}
          onChange={(e) => {
            save({ only: e.target.checked, on });
          }}
        />{' '}
        Only the topics I switch on here. A person is asked for about the rest.
      </label>
      <p className="muted small">
        SAM suggests “on” once you marked 10 answers and more than 95 in 100 are as good as yours or
        better. This counts where the AI already answers by itself: website chat and texts.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Topic</th>
            <th>Good answers</th>
            <th>Wrong</th>
            <th>By itself</th>
          </tr>
        </thead>
        <tbody>
          {view.topics.map((t) => (
            <tr key={t.topic}>
              <td>
                {t.topic} {t.suggest && !t.on ? <Badge tone="good">Ready</Badge> : null}
                {t.on && !t.suggest && (t.wrong > 0 || t.marked >= 10) ? (
                  <Badge tone="warn">Look again</Badge>
                ) : null}
              </td>
              <td>
                {t.good} of {t.marked} marked
                {t.marked < t.answers ? `, ${String(t.answers - t.marked)} to mark` : ''}
              </td>
              <td>{t.wrong}</td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`${t.topic} by itself`}
                  checked={!view.only || t.on}
                  disabled={busy || !view.only}
                  onChange={(e) => {
                    save({
                      only: true,
                      on: e.target.checked ? [...on, t.topic] : on.filter((x) => x !== t.topic),
                    });
                  }}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {view.left === 0 ? null : (
        <p>
          {view.left} {view.left === 1 ? 'question' : 'questions'} it would have left to a person,
          because no article answers them.
        </p>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

function Answer({ item, reload }: { item: Item; reload: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <Card title={item.question}>
      <div className="grid2">
        <div>
          <div className="muted small">You answered, {when(item.askedAt)}</div>
          <p className="pre">{item.realAnswer}</p>
        </div>
        <div>
          <div className="muted small">
            The AI{item.sources.length === 0 ? '' : `, from ${item.sources.join(', ')}`}
          </div>
          <p className="pre">
            {item.answer === '' ? 'I am not sure. I would have asked a person.' : item.answer}
          </p>
        </div>
      </div>
      {item.answer === '' ? null : (
        <div className="row" role="group" aria-label="How good is the AI’s answer?">
          {MARKS.map(([mark, label]) => (
            <button
              key={mark}
              type="button"
              aria-pressed={item.mark === mark}
              className={item.mark === mark ? 'primary' : ''}
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await call('markRehearsal', {
                    id: item.id,
                    mark: item.mark === mark ? null : mark,
                  });
                  reload();
                });
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}
