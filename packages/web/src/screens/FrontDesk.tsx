import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** The AI at the front desk: its questions to website visitors, and its answers to texts. */

// ---------------------------------------------------------------- Questions to visitors

type Rule = 'any' | 'yes' | 'no' | 'least' | 'most' | 'words';
interface Question {
  ask: string;
  rule: Rule;
  value: string;
}
interface QuestionSettings {
  on: boolean;
  questions: Question[];
  bookingPage: string | null;
}

const RULES: Record<Rule, string> = {
  any: 'Any answer is fine',
  yes: 'Yes',
  no: 'No',
  least: 'A number of at least',
  most: 'A number of at most',
  words: 'Has one of these words',
};

export function VisitorQuestions({ can }: { can: Can }) {
  const saved = useLoad<QuestionSettings & { most: number; isOwner: boolean }>('chatQuestions');
  const answers = useLoad<{ on: boolean; mode: string }>(can('aiAnswers') ? 'aiAnswers' : null);
  const pages = useLoad<{ id: string; title: string; active: boolean }[]>(
    can('bookingPages') ? 'bookingPages' : null,
  );
  const [draft, setDraft] = useState<QuestionSettings | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  if (saved.data === null)
    return saved.error === null ? <Loading what="questions" /> : <ErrorNote error={saved.error} />;
  const { on, questions, bookingPage, most, isOwner } = saved.data;
  const now = draft ?? { on, questions, bookingPage };
  const editable = can('saveChatQuestions') && !action.busy;
  const change = (patch: Partial<QuestionSettings>) => {
    setDraft({ ...now, ...patch });
    setNote(null);
  };
  const setQuestion = (at: number, patch: Partial<Question>) => {
    change({ questions: now.questions.map((q, i) => (i === at ? { ...q, ...patch } : q)) });
  };
  return (
    <Card title="Questions the AI asks new visitors">
      <p className="muted">
        In a new website chat, the AI asks your questions one at a time and answers the
        visitor&apos;s own questions in between. Someone whose answers fit gets free times to book;
        everyone else hears that your team will read their answers. You get a task with the answers.
        The visitor never sees who is a good fit, or whether you know them already, and can write
        “person” at any time.
      </p>
      {answers.data !== null && !(answers.data.on && answers.data.mode === 'auto') ? (
        <p role="note">
          This only works while “Answer by itself” is chosen above, because the AI writes to the
          visitor.
        </p>
      ) : null}
      <label className="check">
        <input
          type="checkbox"
          disabled={!editable || (!isOwner && !now.on)}
          checked={now.on}
          onChange={(e) => {
            change({ on: e.target.checked });
          }}
        />
        Ask new visitors these questions
      </label>
      {now.questions.map((q, i) => {
        const n = String(i + 1);
        return (
          <fieldset key={i} className="choices" disabled={!editable}>
            <legend>Question {n}</legend>
            <p>
              <Field label="What the AI asks">
                <input
                  aria-label={`What the AI asks, question ${n}`}
                  maxLength={200}
                  value={q.ask}
                  placeholder="What is your budget?"
                  onChange={(e) => {
                    setQuestion(i, { ask: e.target.value });
                  }}
                />
              </Field>
            </p>
            <Field label="A good answer is">
              <select
                aria-label={`A good answer to question ${n}`}
                value={q.rule}
                onChange={(e) => {
                  setQuestion(i, { rule: e.target.value as Rule, value: '' });
                }}
              >
                {Object.entries(RULES).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            {q.rule === 'least' || q.rule === 'most' || q.rule === 'words' ? (
              <Field label={q.rule === 'words' ? 'Words, with commas between' : 'Number'}>
                <input
                  aria-label={
                    q.rule === 'words' ? `Words for question ${n}` : `Number for question ${n}`
                  }
                  inputMode={q.rule === 'words' ? 'text' : 'decimal'}
                  maxLength={200}
                  value={q.value}
                  onChange={(e) => {
                    setQuestion(i, { value: e.target.value });
                  }}
                />
              </Field>
            ) : null}
            <button
              type="button"
              className="link"
              onClick={() => {
                change({ questions: now.questions.filter((_, at) => at !== i) });
              }}
            >
              Remove question {n}
            </button>
          </fieldset>
        );
      })}
      {editable && now.questions.length < most ? (
        <p>
          <button
            type="button"
            onClick={() => {
              change({ questions: [...now.questions, { ask: '', rule: 'any', value: '' }] });
            }}
          >
            Add a question
          </button>{' '}
          <span className="muted small">At most {most}. Few questions get more answers.</span>
        </p>
      ) : null}
      <Field label="What a good fit is offered">
        <select
          aria-label="What a good fit is offered"
          disabled={!editable}
          value={now.bookingPage ?? ''}
          onChange={(e) => {
            change({ bookingPage: e.target.value === '' ? null : e.target.value });
          }}
        >
          <option value="">A person from your team</option>
          {(pages.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              Free times of “{p.title}”{p.active ? '' : ' (closed now)'}
            </option>
          ))}
        </select>
      </Field>
      {can('saveChatQuestions') ? (
        <p>
          <button
            type="button"
            className="primary"
            disabled={draft === null || action.busy}
            onClick={() => {
              void action.run(async () => {
                await call('saveChatQuestions', { settings: now });
                setDraft(null);
                setNote('Questions saved.');
                saved.reload();
              });
            }}
          >
            Save questions
          </button>
        </p>
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

export interface ChatLead {
  status: 'asking' | 'email' | 'done' | 'stopped';
  fit: 'good' | 'unsure' | 'no' | null;
  answers: { ask: string; answer: string; good: boolean | null }[];
  questions: number;
}
const FITS = { good: 'Good fit', unsure: 'Maybe a fit', no: 'Not a fit by your rules' };

/** On a chat's page: what the visitor answered. */
export function LeadCard({ lead }: { lead: ChatLead | null }) {
  if (lead === null) return null;
  return (
    <Card title="Answers to your questions">
      <p>
        {lead.fit === null ? (
          <Badge tone="plain">
            {lead.status === 'stopped' ? 'Stopped early' : 'The AI is still asking'}
          </Badge>
        ) : (
          <Badge tone={lead.fit === 'good' ? 'good' : 'plain'}>{FITS[lead.fit]}</Badge>
        )}{' '}
        <span className="muted small">
          {lead.answers.length} of {lead.questions} answered
        </span>
      </p>
      <dl>
        {lead.answers.map((a) => (
          <div key={a.ask}>
            <dt>
              <strong>{a.ask}</strong>
            </dt>
            <dd className="pre">
              {a.answer}
              {a.good === null ? <span className="muted small"> (please check)</span> : null}
              {a.good === false ? (
                <span className="muted small"> (not what you look for)</span>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

// ---------------------------------------------------------------- Texts and WhatsApp

interface TextSettings {
  sms: boolean;
  whatsapp: boolean;
  most: number;
}
interface TextAnswer {
  id: string;
  conversationId: string;
  question: string;
  answer: string | null;
  sources: string[];
  wrong: boolean;
  createdAt: string;
}

export function TextAnswerSettings({ can }: { can: Can }) {
  const saved = useLoad<
    TextSettings & {
      connected: boolean;
      hasWhatsapp: boolean;
      hasModel: boolean;
      isOwner: boolean;
    }
  >('textAnswers');
  const [draft, setDraft] = useState<TextSettings | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  if (saved.data === null)
    return saved.error === null ? <Loading what="settings" /> : <ErrorNote error={saved.error} />;
  const s = saved.data;
  const now = draft ?? { sms: s.sms, whatsapp: s.whatsapp, most: s.most };
  const editable = can('saveTextAnswers') && !action.busy;
  const change = (patch: Partial<TextSettings>) => {
    setDraft({ ...now, ...patch });
    setNote(null);
  };
  const box = (key: 'sms' | 'whatsapp', label: string) => (
    <label className="check">
      <input
        type="checkbox"
        disabled={!editable || (!s.isOwner && !now[key])}
        checked={now[key]}
        onChange={(e) => {
          change({ [key]: e.target.checked });
        }}
      />
      {label}
    </label>
  );
  return (
    <Card title="Let the AI answer texts and WhatsApp">
      <p className="muted">
        The same articles and checks as for website visitors. Its first answer says that it is the
        AI assistant of your business. It passes the conversation to your team when someone asks for
        a person, sounds unhappy, or asks something your articles don&apos;t answer. Nobody who
        wrote STOP gets an answer, and WhatsApp answers only go out within 24 hours of the
        customer&apos;s message.
      </p>
      {s.connected ? null : (
        <p role="note">
          Connect Twilio in Settings &gt; Connections first; until then nothing is sent.
        </p>
      )}
      {s.connected && !s.hasWhatsapp && now.whatsapp ? (
        <p role="note">Your Twilio connection has no WhatsApp number yet.</p>
      ) : null}
      {s.hasModel ? null : (
        <p role="note">The local AI is not set up yet. Until it is, your team answers.</p>
      )}
      {box('sms', 'Answer texts by itself')}
      {box('whatsapp', 'Answer WhatsApp messages by itself')}
      <Field label="Most answers in one conversation, then a person takes over">
        <select
          aria-label="Most answers in one conversation"
          disabled={!editable}
          value={String(now.most)}
          onChange={(e) => {
            change({ most: Number(e.target.value) });
          }}
        >
          {Array.from({ length: 10 }, (_, i) => (
            <option key={i} value={String(i + 1)}>
              {i + 1}
            </option>
          ))}
        </select>
      </Field>
      <p className="muted small">Each answer costs what a text costs at your provider.</p>
      {can('saveTextAnswers') ? (
        <p>
          <button
            type="button"
            className="primary"
            disabled={draft === null || action.busy}
            onClick={() => {
              void action.run(async () => {
                await call('saveTextAnswers', { settings: now });
                setDraft(null);
                setNote('Text answers saved.');
                saved.reload();
              });
            }}
          >
            Save text answers
          </button>
        </p>
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
      <TextResults />
    </Card>
  );
}

function TextResults() {
  const results = useLoad<{
    sent: number;
    wrong: number;
    handedOver: number;
    latest: TextAnswer[];
    noArticle: TextAnswer[];
  }>('textAnswerResults', { days: 30 });
  const r = results.data;
  if (r === null) return <ErrorNote error={results.error} />;
  const list = (rows: TextAnswer[]) => (
    <ul className="list">
      {rows.map((a) => (
        <li key={a.id}>
          <a href={`#/inbox/${a.conversationId}`}>{a.question}</a>{' '}
          <span className="muted small">
            {day(a.createdAt)}
            {a.sources.length === 0 ? '' : ` · from ${a.sources.join(', ')}`}
            {a.wrong ? ' · marked wrong' : ''}
          </span>
          {a.answer === null ? null : <p className="pre">{a.answer}</p>}
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <h3>Texts in the last 30 days</h3>
      {r.sent === 0 && r.handedOver === 0 ? (
        <Empty>No texts answered by the AI yet.</Empty>
      ) : (
        <p>
          Answers sent: {r.sent}. Passed to a person: {r.handedOver}. Marked wrong: {r.wrong}.
        </p>
      )}
      {r.latest.length === 0 ? null : list(r.latest)}
      {r.noArticle.length === 0 ? null : (
        <>
          <h3>Texts your articles don&apos;t answer</h3>
          {list(r.noArticle)}
        </>
      )}
    </>
  );
}

const WHY: Record<string, string> = {
  customer: 'They asked for a person, so the AI stays quiet here.',
  team: 'Your team has this conversation, so the AI stays quiet here.',
  unknown: 'Your articles don’t answer their question, so the AI left it to you.',
  upset: 'They sounded unhappy, so the AI left it to you.',
  limit: 'The AI gave as many answers as you allow, so it is your turn.',
};

/** In a conversation by text: who has it, and what the AI answered from what. */
export function TextAiCard({ id, can, changed }: { id: string; can: Can; changed: unknown }) {
  const settings = useLoad<TextSettings>(can('textAnswers') ? 'textAnswers' : null);
  const ai = useLoad<{ handover: { why: string } | null; answers: TextAnswer[] }>(
    can('textAi') ? 'textAi' : null,
    { id },
    [changed],
  );
  const action = useAction();
  const on = settings.data !== null && (settings.data.sms || settings.data.whatsapp);
  if (ai.data === null || (!on && ai.data.answers.length === 0)) return null;
  const { handover, answers } = ai.data;
  return (
    <Card title="The AI in this conversation">
      <p>
        {handover === null
          ? 'The AI may answer the next message by itself. It stops once one of you answers.'
          : WHY[handover.why]}
      </p>
      {handover === null
        ? can('takeOverText') && (
            <ActionButton
              label="Take over from the AI"
              run={() => call('takeOverText', { id })}
              done={ai.reload}
            />
          )
        : can('giveTextToAi') && (
            <ActionButton
              label="Let the AI answer again"
              run={() => call('giveTextToAi', { id })}
              done={ai.reload}
            />
          )}
      {answers.length === 0 ? null : (
        <ul className="list">
          {answers.map((a) => (
            <li key={a.id}>
              <p className="pre">{a.answer}</p>
              <span className="muted small">
                {a.sources.length === 0 ? '' : `From: ${a.sources.join(', ')}. `}
                {a.wrong ? 'Marked wrong. ' : ''}
              </span>
              {can('markTextAnswer') ? (
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    void action
                      .run(() => call('markTextAnswer', { id: a.id, wrong: !a.wrong }))
                      .then(ai.reload);
                  }}
                >
                  {a.wrong ? 'It was right after all' : 'This answer was wrong'}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={action.error ?? ai.error} />
    </Card>
  );
}
