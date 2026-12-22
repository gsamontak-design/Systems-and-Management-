import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import { ContactPicker, MarketingTabs } from './Marketing.js';

type Can = (op: string) => boolean;
type QuestionType = 'stars' | 'score' | 'yesno' | 'choice' | 'choices' | 'text';
interface Question {
  id?: string;
  type: QuestionType;
  label: string;
  options: string[];
  required: boolean;
}
interface Survey {
  id: string;
  name: string;
  intro: string | null;
  thankYou: string;
  questions: Question[];
  active: boolean;
  createdAt: string;
}
interface Results {
  survey: Survey;
  link: string | null;
  people: number;
  questions: {
    question: Question & { id: string };
    answered: number;
    average: number | null;
    counts: { answer: string; n: number }[];
    texts: { text: string; contactId: string | null; name: string | null; at: string }[];
  }[];
}

const TYPES: [QuestionType, string][] = [
  ['stars', 'A mark from 1 to 5'],
  ['score', 'A score from 0 to 10'],
  ['yesno', 'Yes or no'],
  ['choice', 'Pick one'],
  ['choices', 'Pick as many as you like'],
  ['text', 'In their own words'],
];
const picks = (t: QuestionType) => t === 'choice' || t === 'choices';
/** The options box holds plain lines while someone types; they are tidied when saving. */
interface Draft {
  key: number;
  id?: string;
  type: QuestionType;
  label: string;
  options: string;
  required: boolean;
}

function SurveyForm({
  initial,
  onSave,
  onCancel,
}: {
  initial?: Survey;
  onSave: (survey: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [intro, setIntro] = useState(initial?.intro ?? '');
  const [thankYou, setThankYou] = useState(initial?.thankYou ?? 'Thank you! Your answers help us.');
  const [next, setNext] = useState(initial?.questions.length ?? 1);
  const [questions, setQuestions] = useState<Draft[]>(
    initial?.questions.map((q, i) => ({ ...q, key: i, options: q.options.join('\n') })) ?? [
      { key: 0, type: 'stars', label: '', options: '', required: true },
    ],
  );
  const { busy, error, run } = useAction();
  const change = (key: number, patch: Partial<Draft>) => {
    setQuestions(questions.map((q) => (q.key === key ? { ...q, ...patch } : q)));
  };
  const move = (i: number, by: number) => {
    const list = [...questions];
    const [q] = list.splice(i, 1);
    if (q !== undefined) list.splice(i + by, 0, q);
    setQuestions(list);
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          onSave({
            name,
            intro: intro.trim() === '' ? null : intro,
            thankYou,
            questions: questions.map((q) => ({
              ...(q.id === undefined ? {} : { id: q.id }),
              type: q.type,
              label: q.label,
              required: q.required,
              ...(picks(q.type)
                ? {
                    options: q.options
                      .split('\n')
                      .map((o) => o.trim())
                      .filter((o) => o !== ''),
                  }
                : {}),
            })),
          }),
        );
      }}
    >
      <Field label="Survey name (people see it)">
        <input
          value={name}
          required
          maxLength={200}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="A line before the questions (optional)">
        <textarea
          value={intro}
          maxLength={1000}
          onChange={(e) => {
            setIntro(e.target.value);
          }}
        />
      </Field>
      <ol className="plain">
        {questions.map((q, i) => {
          const n = String(i + 1);
          return (
            <li key={q.key} style={{ marginBottom: 16 }}>
              <Field label={`Question ${n}`}>
                <input
                  value={q.label}
                  required
                  maxLength={300}
                  onChange={(e) => {
                    change(q.key, { label: e.target.value });
                  }}
                />
              </Field>
              <Field label={`How people answer question ${n}`}>
                <select
                  value={q.type}
                  onChange={(e) => {
                    change(q.key, { type: e.target.value as QuestionType });
                  }}
                >
                  {TYPES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
              {picks(q.type) ? (
                <Field label={`Answers to question ${n}, one on each line`}>
                  <textarea
                    value={q.options}
                    required
                    onChange={(e) => {
                      change(q.key, { options: e.target.value });
                    }}
                  />
                </Field>
              ) : null}
              <div className="row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={q.required}
                    onChange={(e) => {
                      change(q.key, { required: e.target.checked });
                    }}
                  />
                  Must be answered
                </label>
                {i === 0 ? null : (
                  <button
                    type="button"
                    aria-label={`Move question ${n} up`}
                    onClick={() => {
                      move(i, -1);
                    }}
                  >
                    Up
                  </button>
                )}
                {questions.length === 1 ? null : (
                  <button
                    type="button"
                    aria-label={`Remove question ${n}`}
                    onClick={() => {
                      setQuestions(questions.filter((x) => x.key !== q.key));
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {questions.length >= 20 ? null : (
        <button
          type="button"
          onClick={() => {
            setQuestions([
              ...questions,
              { key: next, type: 'text', label: '', options: '', required: false },
            ]);
            setNext(next + 1);
          }}
        >
          Add a question
        </button>
      )}
      <Field label="What people read after sending">
        <input
          value={thankYou}
          required
          maxLength={500}
          onChange={(e) => {
            setThankYou(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save survey
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** On the Surveys screen: the business's own surveys. */
export function OwnSurveysCard({ can }: { can: Can }) {
  const list = useLoad<(Survey & { answers: number })[]>('ownSurveys');
  const [adding, setAdding] = useState(false);
  return (
    <Card title="Your own surveys">
      <ErrorNote error={list.error} />
      {adding ? (
        <SurveyForm
          onCancel={() => {
            setAdding(false);
          }}
          onSave={async (survey) => {
            const s = await call<Survey>('saveOwnSurvey', { survey });
            go(`/surveys/${s.id}`);
          }}
        />
      ) : (
        <>
          {list.data === null ? (
            <Loading what="surveys" />
          ) : list.data.length === 0 ? (
            <Empty>Ask anything you like, with your own questions.</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Survey</th>
                  <th>Answers</th>
                  <th>Made</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <a href={`#/surveys/${s.id}`}>{s.name}</a>{' '}
                      {s.active ? null : <Badge tone="plain">closed</Badge>}
                    </td>
                    <td>{s.answers}</td>
                    <td>{day(s.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {can('saveOwnSurvey') ? (
            <button
              type="button"
              onClick={() => {
                setAdding(true);
              }}
            >
              New survey
            </button>
          ) : null}
        </>
      )}
    </Card>
  );
}

const shown = (answer: string) => (answer === 'yes' ? 'Yes' : answer === 'no' ? 'No' : answer);

export function OwnSurveyPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<Results>('ownSurvey', { id });
  const [editing, setEditing] = useState(false);
  const [contactId, setContactId] = useState('');
  const [sent, setSent] = useState(false);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="survey" />;
  const { survey, link, people, questions } = data.data;
  const { id: _id, createdAt: _made, ...rest } = survey;
  const editable = { ...rest, questions: rest.questions };
  return (
    <>
      <Header title={survey.name}>
        {can('saveOwnSurvey') ? (
          <>
            <button
              type="button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              Edit
            </button>
            <ActionButton
              label={survey.active ? 'Close survey' : 'Open survey'}
              run={() =>
                call('saveOwnSurvey', {
                  id,
                  survey: {
                    name: editable.name,
                    intro: editable.intro,
                    thankYou: editable.thankYou,
                    questions: editable.questions,
                    active: !survey.active,
                  },
                })
              }
              done={data.reload}
            />
          </>
        ) : null}
        {can('deleteOwnSurvey') ? (
          <ActionButton
            label="Delete survey"
            confirm={`Delete "${survey.name}" and its ${String(people)} answers? This can not be undone.`}
            run={() => call('deleteOwnSurvey', { id })}
            done={() => {
              go('/surveys');
            }}
          />
        ) : null}
      </Header>
      <MarketingTabs current="surveys" can={can} />
      <p>
        <a href="#/surveys">← All surveys</a>
      </p>
      {editing ? (
        <Card title="Edit survey">
          <SurveyForm
            initial={survey}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (changed) => {
              await call('saveOwnSurvey', { id, survey: changed });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : null}
      <Card title="Ask people">
        {!survey.active ? (
          <p>This survey is closed. Nobody can answer it now.</p>
        ) : link === null ? (
          <p className="muted">
            People answer on a page of your online relay. Connect it in Settings, or update it if it
            is an older version.
          </p>
        ) : (
          <>
            {can('sendOwnSurvey') ? (
              <div className="row">
                <ContactPicker
                  label="Who to ask"
                  value={contactId}
                  onChange={(c) => {
                    setContactId(c);
                    setSent(false);
                  }}
                />
                {contactId === '' ? null : (
                  <ActionButton
                    primary
                    label="Email the survey"
                    run={() => call('sendOwnSurvey', { id, contactId })}
                    done={() => {
                      setSent(true);
                      setContactId('');
                    }}
                  />
                )}
              </div>
            ) : null}
            {sent ? <p role="status">Survey sent.</p> : null}
            <CopyBox label="Open link, for a newsletter or your website" value={link} />
            <p className="muted">
              Answers from the open link have no name, and one person can answer more than once.
            </p>
          </>
        )}
      </Card>
      <Card title={`Answers: ${String(people)}`}>
        {people === 0 ? (
          <Empty>Nobody has answered yet.</Empty>
        ) : (
          questions.map((r) => (
            <section key={r.question.id} style={{ marginBottom: 24 }}>
              <h3>{r.question.label}</h3>
              <p className="muted">
                {r.answered} of {people} answered
                {r.average === null ? '' : `, ${String(r.average)} on average`}
              </p>
              {r.counts.length === 0 ? null : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Answer</th>
                      <th>People</th>
                      <th>Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.counts.map((c) => (
                      <tr key={c.answer}>
                        <td>{shown(c.answer)}</td>
                        <td>{c.n}</td>
                        <td>
                          {r.answered === 0
                            ? ''
                            : `${String(Math.round((c.n / r.answered) * 100))}%`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <ul>
                {r.texts.map((t, i) => (
                  <li key={i}>
                    <span className="pre">{t.text}</span>{' '}
                    <span className="muted">
                      {t.contactId === null ? (
                        'no name'
                      ) : (
                        <a href={`#/contacts/${t.contactId}`}>{t.name ?? 'customer'}</a>
                      )}
                      , {day(t.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </Card>
    </>
  );
}
