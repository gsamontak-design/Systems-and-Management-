import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { MarketingTabs } from './Marketing.js';

type Can = (op: string) => boolean;
interface Finding {
  ok: boolean;
  says: string;
  pages: string[];
}
interface Check {
  id: string;
  address: string;
  pages: number;
  stopped: string | null;
  search: Finding[];
  ai: Finding[];
  createdAt: string;
}
interface Checks {
  last: Check | null;
  history: {
    id: string;
    address: string;
    createdAt: string;
    pages: number;
    fine: number;
    of: number;
  }[];
}

const pagesOf = (n: number) => `${String(n)} ${n === 1 ? 'page' : 'pages'}`;

function Findings({ title, list }: { title: string; list: Finding[] }) {
  // What needs work comes first.
  const sorted = [...list].sort((a, b) => Number(a.ok) - Number(b.ok));
  return (
    <>
      <h3>{title}</h3>
      <ul className="plain">
        {sorted.map((f) => (
          <li key={f.says} style={{ marginBottom: 8 }}>
            <Badge tone={f.ok ? 'good' : 'warn'}>{f.ok ? 'fine' : 'to do'}</Badge> {f.says}
            {f.pages.length === 0 ? null : (
              <details>
                <summary>Which pages</summary>
                <ul>
                  {f.pages.map((p) => (
                    <li key={p} style={{ overflowWrap: 'anywhere' }}>
                      {p}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

function SiteCheckCard({ can }: { can: Can }) {
  const checks = useLoad<Checks>('siteChecks');
  const [typed, setTyped] = useState<string | null>(null);
  const [own, setOwn] = useState(false);
  const { busy, error, run } = useAction();
  const last = checks.data?.last ?? null;
  const address = typed ?? last?.address ?? '';
  return (
    <Card title="Check your website">
      <p className="muted">
        SAM opens up to 30 pages of your website, one each second, and looks at what search engines
        look at. It follows the website’s own rules for programs (robots.txt).
      </p>
      {can('checkSite') ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await call('checkSite', { address, own });
              checks.reload();
            });
          }}
        >
          <Field label="Address of your website">
            <input
              value={address}
              required
              placeholder="example.com"
              onChange={(e) => {
                setTyped(e.target.value);
              }}
            />
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={own}
              onChange={(e) => {
                setOwn(e.target.checked);
              }}
            />
            This is our website, or one we look after
          </label>
          <p>
            <button type="submit" className="primary" disabled={busy || !own}>
              {busy ? 'Checking…' : 'Check website'}
            </button>
          </p>
          {busy ? (
            <p role="status">
              Reading your website. This can take up to three minutes; you can go on working and
              come back.
            </p>
          ) : null}
        </form>
      ) : null}
      <ErrorNote error={error ?? checks.error} />
      {checks.data === null ? (
        <Loading what="checks" />
      ) : last === null ? (
        <Empty>Not checked yet.</Empty>
      ) : (
        <>
          <p>
            {last.address}: {pagesOf(last.pages)} looked at on {day(last.createdAt)}.{' '}
            {last.stopped ?? ''}
          </p>
          <Findings title="Search engines" list={last.search} />
          <Findings title="Ready for AI answers" list={last.ai} />
          {checks.data.history.length < 2 ? null : (
            <details>
              <summary>Earlier checks</summary>
              <table className="table">
                <thead>
                  <tr>
                    <th>Day</th>
                    <th>Website</th>
                    <th>Pages</th>
                    <th>Points that were fine</th>
                  </tr>
                </thead>
                <tbody>
                  {checks.data.history.map((h) => (
                    <tr key={h.id}>
                      <td>{day(h.createdAt)}</td>
                      <td>{h.address}</td>
                      <td>{h.pages}</td>
                      <td>
                        {h.fine} of {h.of}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </>
      )}
    </Card>
  );
}

interface Answer {
  id: string;
  service: string;
  askedOn: string;
  named: boolean;
  linked: boolean;
  others: string | null;
  note: string | null;
}
interface AiSearch {
  questions: { id: string; question: string; answers: Answer[] }[];
  months: { month: string; asked: number; named: number; linked: number }[];
  services: { service: string; asked: number; named: number }[];
}
const SERVICES = ['ChatGPT', 'Google', 'Copilot', 'Perplexity', 'Claude', 'Gemini'];
const said = (a: Answer) => (a.linked ? 'named, with a link' : a.named ? 'named' : 'not named');

function AnswerForm({ questionId, onDone }: { questionId: string; onDone: () => void }) {
  const [service, setService] = useState(SERVICES[0] ?? '');
  // The computer's own calendar day, not the day in London.
  const [askedOn, setAskedOn] = useState(() => new Date().toLocaleDateString('en-CA'));
  const [result, setResult] = useState('');
  const [others, setOthers] = useState('');
  const { busy, error, run } = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await call('recordAiSearchAnswer', {
            answer: {
              questionId,
              service,
              askedOn,
              named: result !== 'no',
              linked: result === 'link',
              others,
            },
          });
          onDone();
        });
      }}
    >
      <Field label="Asked">
        <select
          value={service}
          onChange={(e) => {
            setService(e.target.value);
          }}
        >
          {SERVICES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </Field>
      <Field label="On">
        <input
          type="date"
          required
          value={askedOn}
          onChange={(e) => {
            setAskedOn(e.target.value);
          }}
        />
      </Field>
      <Field label="Did the answer name you?">
        <select
          required
          value={result}
          onChange={(e) => {
            setResult(e.target.value);
          }}
        >
          <option value="">Choose…</option>
          <option value="link">Yes, with a link to our website</option>
          <option value="yes">Yes, without a link</option>
          <option value="no">No</option>
        </select>
      </Field>
      <Field label="Who else was named (optional)">
        <input
          value={others}
          maxLength={500}
          onChange={(e) => {
            setOthers(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save answer
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AiSearchCard({ can }: { can: Can }) {
  const view = useLoad<AiSearch>('aiSearch');
  const [question, setQuestion] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Do AI answers name you?">
      <p className="muted">
        SAM does not ask these services for you: reading their answers with a program is against
        their rules or costs money. Ask them yourself what a customer would ask, and write down what
        came back. Use a private window, so the answer is not shaped by you. Answers differ from
        person to person and day to day, so look at the trend, not at one answer.
      </p>
      <ErrorNote error={error ?? view.error} />
      {view.data === null ? (
        <Loading what="questions" />
      ) : (
        <>
          {view.data.questions.length === 0 ? (
            <Empty>
              No questions yet. Try “Who is a good florist in Leeds?” with your own trade and town.
            </Empty>
          ) : null}
          {view.data.questions.map((q) => (
            <section key={q.id} style={{ marginBottom: 20 }}>
              <h3>{q.question}</h3>
              {q.answers.length === 0 ? (
                <p className="muted">Not asked yet.</p>
              ) : (
                <ul>
                  {q.answers.slice(0, 10).map((a) => (
                    <li key={a.id}>
                      {a.service}, {day(a.askedOn)}: {said(a)}
                      {a.others === null ? '' : `. Also named: ${a.others}`}{' '}
                      {can('removeAiSearchAnswer') ? (
                        <ActionButton
                          label="Remove"
                          run={() => call('removeAiSearchAnswer', { id: a.id })}
                          done={view.reload}
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
              {open === q.id ? (
                <AnswerForm
                  questionId={q.id}
                  onDone={() => {
                    setOpen(null);
                    view.reload();
                  }}
                />
              ) : can('recordAiSearchAnswer') ? (
                <div className="row">
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(q.id);
                    }}
                  >
                    Write down an answer
                  </button>
                  <ActionButton
                    label="Remove question"
                    confirm="Remove this question and the answers written down for it?"
                    run={() => call('removeAiSearchQuestion', { id: q.id })}
                    done={view.reload}
                  />
                </div>
              ) : null}
            </section>
          ))}
          {can('addAiSearchQuestion') ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await call('addAiSearchQuestion', { question });
                  setQuestion('');
                  view.reload();
                });
              }}
            >
              <Field label="A question a customer might ask">
                <input
                  value={question}
                  required
                  maxLength={300}
                  onChange={(e) => {
                    setQuestion(e.target.value);
                  }}
                />
              </Field>
              <button type="submit" disabled={busy}>
                Add question
              </button>
            </form>
          ) : null}
          {view.data.months.length === 0 ? null : (
            <>
              <h3>Trend</h3>
              <table className="table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>Answers written down</th>
                    <th>Named you</th>
                    <th>With a link</th>
                  </tr>
                </thead>
                <tbody>
                  {view.data.months.map((m) => (
                    <tr key={m.month}>
                      <td>{m.month}</td>
                      <td>{m.asked}</td>
                      <td>
                        {m.named} ({Math.round((m.named / m.asked) * 100)}%)
                      </td>
                      <td>{m.linked}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p>
                By service:{' '}
                {view.data.services
                  .map((s) => `${s.service} ${String(s.named)} of ${String(s.asked)}`)
                  .join(', ')}
                .
              </p>
            </>
          )}
        </>
      )}
    </Card>
  );
}

export function FindOnline({ can }: { can: Can }) {
  return (
    <>
      <Header title="Being found online" />
      <MarketingTabs current="found" can={can} />
      <SiteCheckCard can={can} />
      <AiSearchCard can={can} />
    </>
  );
}
