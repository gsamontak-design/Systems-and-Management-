import { useState } from 'react';
import { call, saveFile, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { RecordPicker } from './RecordPicker.js';

interface Learned {
  ideas: { what: string; rule: string; times: number }[];
  lessons: { id: string; rule: string; by: string | null; createdAt: string }[];
  examples: { id: string; question: string; draft: string | null; sent: string }[];
  unsure: { ids: string[]; question: string; times: number; lastAt: string }[];
}

/** What the AI learned from the team, to see, correct, take back and take along. */
export function AiLessons({ can }: { can: (op: string) => boolean }) {
  const { data, error, reload } = useLoad<Learned>('aiLessons');
  return (
    <>
      <Header title="What the AI learned" />
      <SettingsTabs current="ai-lessons" can={can} />
      <p>
        SAM keeps what you send next to what the AI drafted, without names, numbers and addresses,
        and shows the AI your best earlier answers. Nothing becomes a rule without your yes.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="what it learned" />
      ) : (
        <>
          {data.ideas.length === 0 ? null : (
            <Card title="Always do this?">
              <ul className="list">
                {data.ideas.map((i) => (
                  <li key={i.what} className="row between">
                    <span>
                      <b>{i.rule}</b>
                      <div className="muted small">You changed this {i.times} times.</div>
                    </span>
                    <span className="row">
                      <ActionButton
                        primary
                        label="Yes, always"
                        run={() => call('answerLessonIdea', { what: i.what, yes: true })}
                        done={reload}
                      />
                      <ActionButton
                        label="No"
                        run={() => call('answerLessonIdea', { what: i.what, yes: false })}
                        done={reload}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Lessons lessons={data.lessons} reload={reload} />
          <Card title="What the AI was not sure about">
            {data.unsure.length === 0 ? (
              <p>Nothing now. Questions your texts and records don’t answer are counted here.</p>
            ) : (
              <ul className="list">
                {data.unsure.map((u) => (
                  <li key={u.ids[0]} className="row between">
                    <span>
                      {u.question}
                      <div className="muted small">
                        Asked {u.times} {u.times === 1 ? 'time' : 'times'}, last on {when(u.lastAt)}
                      </div>
                    </span>
                    <span className="row">
                      <ActionButton
                        label="Write an article"
                        run={async () => {
                          const a = await call<{ id: string }>('articleForUnsure', {
                            question: u.question,
                            ids: u.ids,
                          });
                          window.location.hash = `#/help/${a.id}`;
                        }}
                      />
                      <ActionButton
                        label="Not needed"
                        run={() => call('clearAiUnsure', { ids: u.ids })}
                        done={reload}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Examples examples={data.examples} reload={reload} />
          <TakeAway reload={reload} />
        </>
      )}
    </>
  );
}

function Lessons({ lessons, reload }: { lessons: Learned['lessons']; reload: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [rule, setRule] = useState('');
  const [day, setDay] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title="Lessons the AI follows">
      {lessons.length === 0 ? <p>None yet.</p> : null}
      <ul className="list">
        {lessons.map((l) => (
          <li key={l.id} className="row between">
            <span>
              {l.rule}
              <div className="muted small">
                {l.by === null ? '' : `${l.by}, `}
                {when(l.createdAt)}
              </div>
            </span>
            <span className="row">
              <button
                type="button"
                onClick={() => {
                  setEditing(l.id);
                  setRule(l.rule);
                }}
              >
                Change
              </button>
              <ActionButton
                label="Delete"
                run={() => call('deleteAiLesson', { id: l.id })}
                done={reload}
              />
            </span>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await call('saveAiLesson', { rule, ...(editing === null ? {} : { id: editing }) });
            setEditing(null);
            setRule('');
            reload();
          });
        }}
      >
        <Field label={editing === null ? 'Teach it something' : 'Change the lesson'}>
          <input
            value={rule}
            maxLength={300}
            placeholder="Offer a call when somebody is unhappy."
            onChange={(e) => {
              setRule(e.target.value);
            }}
          />
        </Field>
        <button type="submit" disabled={busy || rule.trim().length < 3}>
          Save lesson
        </button>
      </form>
      <ErrorNote error={error} />
      <details>
        <summary>Go back to how it was on a day</summary>
        <Field label="Day">
          <input
            type="date"
            value={day}
            onChange={(e) => {
              setDay(e.target.value);
            }}
          />
        </Field>
        {day === '' ? null : (
          <ActionButton
            label="Go back"
            confirm="Use only the lessons of that day? The ones from later are set aside."
            run={() => call('aiLessonsBackTo', { day })}
            done={reload}
          />
        )}
      </details>
    </Card>
  );
}

function Examples({ examples, reload }: { examples: Learned['examples']; reload: () => void }) {
  const [contactId, setContactId] = useState('');
  return (
    <Card title="Answers it learns from">
      {examples.length === 0 ? (
        <Empty>Answer a ticket, a chat or an email, and it is kept here.</Empty>
      ) : (
        <details>
          <summary>The last {examples.length}</summary>
          <ul className="list">
            {examples.map((e) => (
              <li key={e.id} className="row between">
                <span>
                  <b>{e.question}</b>
                  {e.draft === null ? null : <div className="muted">The AI: {e.draft}</div>}
                  <div>You: {e.sent}</div>
                </span>
                <ActionButton
                  label="Delete"
                  run={() => call('deleteAiExample', { id: e.id })}
                  done={reload}
                />
              </li>
            ))}
          </ul>
        </details>
      )}
      <p>To forget a customer, choose them here.</p>
      <div className="row">
        <RecordPicker type="contact" label="Customer" value={contactId} onChange={setContactId} />
        {contactId === '' ? null : (
          <ActionButton
            label="Forget everything from this customer"
            confirm="Delete every example that came from this customer?"
            run={() => call('forgetAiCustomer', { contactId })}
            done={reload}
          />
        )}
      </div>
    </Card>
  );
}

/** One open file, for another SAM or another program. */
function TakeAway({ reload }: { reload: () => void }) {
  const [examples, setExamples] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Take your AI with you">
      <p>Lessons, skills, facts and your way of writing, in one file that any program can read.</p>
      <label className="check">
        <input
          type="checkbox"
          checked={examples}
          onChange={(e) => {
            setExamples(e.target.checked);
          }}
        />{' '}
        Also the answers it learns from. Names and numbers are out, but they are still words of your
        customers.
      </label>
      <div className="row">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              const file = await call('takeAiAway', { examples });
              saveFile('my-ai.json', JSON.stringify(file, null, 2), 'application/json');
            });
          }}
        >
          Save the file
        </button>
        <label className="row">
          <span>Bring one in</span>
          <input
            type="file"
            accept="application/json,.json"
            disabled={busy}
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              if (file === undefined) return;
              void run(async () => {
                let read: unknown;
                try {
                  read = JSON.parse(await file.text());
                } catch {
                  throw new Error('This is not a file SAM can read.');
                }
                const r = await call<{ added: number; skipped: number }>('bringAi', { file: read });
                setDone(`Added ${String(r.added)}. ${String(r.skipped)} were here already.`);
                reload();
              });
            }}
          />
        </label>
      </div>
      <ErrorNote error={error} />
      {done === null ? null : <p role="status">{done}</p>}
    </Card>
  );
}
