import { useEffect, useState } from 'react';
import { call, day, downloadFrom, when } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { TextAnswerSettings, VisitorQuestions, type ChatLead } from './FrontDesk.js';
import { base64, size } from './RecordCards.js';
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;

/** AI answers for website visitors, and what a chat shows because of them. */

interface Settings {
  on: boolean;
  mode: 'suggest' | 'auto';
  translate: boolean;
}
interface SavedSettings extends Settings {
  teamLanguage: string;
  languages: { code: string; name: string }[];
  hasModel: boolean;
  isOwner: boolean;
}

interface AiAnswer {
  id: string;
  chatId: string;
  messageId: string;
  question: string;
  answer: string | null;
  teamAnswer: string | null;
  sources: string[];
  status: 'waiting' | 'suggested' | 'sent' | 'dismissed' | 'no_article' | 'skipped';
  result: 'solved' | 'handed_over' | 'wrong' | null;
  replyId: string | null;
  createdAt: string;
}

const languageName = (code: string): string =>
  new Intl.DisplayNames('en', { type: 'language' }).of(code) ?? code;

/** Loads again every so often while the screen is open. */
function useEvery(ms: number, reload: () => void) {
  useEffect(() => {
    const timer = setInterval(reload, ms);
    return () => {
      clearInterval(timer);
    };
  }, [ms, reload]);
}

// ---------------------------------------------------------------- The switch and the results

export function AiAnswers({ can }: { can: Can }) {
  return (
    <>
      <Header title="AI answers" />
      <SupportTabs current="ai-answers" can={can} />
      <AnswerSettings can={can} />
      <VisitorQuestions can={can} />
      <TextAnswerSettings can={can} />
      <Results can={can} />
    </>
  );
}

const MODES = [
  {
    value: 'off',
    title: 'Off',
    text: 'The AI does not look at visitors’ questions. Instant answers with matching articles still work.',
  },
  {
    value: 'suggest',
    title: 'Suggest only, I press send',
    text: 'The AI writes an answer next to the question. Nothing reaches the visitor until someone on your team sends it.',
  },
  {
    value: 'auto',
    title: 'Answer by itself',
    text: 'The AI answers visitors straight away, without anyone checking first. Only an owner can choose this.',
  },
] as const;

function AnswerSettings({ can }: { can: Can }) {
  const saved = useLoad<SavedSettings>('aiAnswers');
  const [draft, setDraft] = useState<(Settings & { teamLanguage: string }) | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  if (saved.data === null)
    return saved.error === null ? <Loading what="settings" /> : <ErrorNote error={saved.error} />;
  const s = saved.data;
  const now = draft ?? {
    on: s.on,
    mode: s.mode,
    translate: s.translate,
    teamLanguage: s.teamLanguage,
  };
  const editable = can('saveAiAnswers');
  const chosen = now.on ? now.mode : 'off';
  const change = (patch: Partial<typeof now>) => {
    setDraft({ ...now, ...patch });
    setNote(null);
  };
  return (
    <Card title="Let the AI answer website visitors">
      <p className="muted">
        This is separate from your automations, where a person always approves what the AI writes.
        The AI runs on this computer and answers only from your published help articles and files
        marked OK for customers. If they don&apos;t hold the answer, it says so and offers a person.
        SAM checks each answer and holds back prices, promises, discounts and links that are not in
        your articles. An AI can still misread an article, so look at the results below now and
        then.
      </p>
      {s.hasModel ? null : (
        <p role="note">
          The local AI is not set up yet. Until it is, visitors get instant answers.
        </p>
      )}
      <fieldset className="choices ai-modes" disabled={!editable || action.busy}>
        <legend>What the AI may do</legend>
        {MODES.map((m) => (
          <label key={m.value} className="check">
            <input
              type="radio"
              name="ai-answers"
              checked={chosen === m.value}
              disabled={m.value === 'auto' && !s.isOwner}
              onChange={() => {
                change(m.value === 'off' ? { on: false } : { on: true, mode: m.value });
              }}
            />
            <span>
              <strong>{m.title}</strong>
              <br />
              <span className="muted">{m.text}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="muted">
        Every message the AI writes says that it is AI. That can&apos;t be switched off. A visitor
        can ask for a person at any time, and once one of you replies the AI stays quiet in that
        chat.
      </p>
      <Field label="Language of your team and your articles">
        <select
          aria-label="Language of your team and your articles"
          disabled={!editable}
          value={now.teamLanguage}
          onChange={(e) => {
            change({ teamLanguage: e.target.value });
          }}
        >
          {s.languages.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </Field>
      <label className="check">
        <input
          type="checkbox"
          disabled={!editable}
          checked={now.translate}
          onChange={(e) => {
            change({ translate: e.target.checked });
          }}
        />
        Translate what visitors write in other languages for us, on this computer
      </label>
      {editable ? (
        <p>
          <button
            type="button"
            className="primary"
            disabled={draft === null || action.busy}
            onClick={() => {
              void action.run(async () => {
                const { teamLanguage, ...settings } = now;
                await call('saveAiAnswers', { settings, teamLanguage });
                setDraft(null);
                setNote('Saved.');
                saved.reload();
              });
            }}
          >
            Save AI answers
          </button>
        </p>
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

interface ResultsData {
  sent: number;
  solved: number;
  handedOver: number;
  wrong: number;
  open: number;
  noArticle: { id: string; chatId: string; question: string; at: string }[];
  wrongAnswers: AiAnswer[];
}

function Results({ can }: { can: Can }) {
  const [days, setDays] = useState('30');
  const results = useLoad<ResultsData>('aiAnswerResults', { days: Number(days) });
  const r = results.data;
  return (
    <>
      <Card
        title="How the answers did"
        actions={
          <select
            aria-label="Results from"
            value={days}
            onChange={(e) => {
              setDays(e.target.value);
            }}
          >
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
          </select>
        }
      >
        <ErrorNote error={results.error} />
        {r === null ? null : r.sent === 0 ? (
          <Empty>No AI answers sent yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Answers sent</th>
                <th>Solved</th>
                <th>Handed over</th>
                <th>Wrong</th>
                <th>No word yet</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{r.sent}</td>
                <td>{r.solved}</td>
                <td>{r.handedOver}</td>
                <td>{r.wrong}</td>
                <td>{r.open}</td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="muted">
          Solved: the visitor pressed “Yes, that helped”. Wrong: someone on your team marked it in
          the chat.
        </p>
        {r === null || r.wrongAnswers.length === 0 ? null : (
          <>
            <h3>Answers marked wrong</h3>
            <ul className="list">
              {r.wrongAnswers.map((a) => (
                <li key={a.id}>
                  <a href={`#/chats/${a.chatId}`}>{a.question}</a>{' '}
                  <span className="muted small">
                    {day(a.createdAt)}
                    {a.sources.length === 0 ? '' : ` · from ${a.sources.join(', ')}`}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
      <Card title="Questions without an article">
        {r === null ? null : r.noArticle.length === 0 ? (
          <Empty>None. Questions your articles can&apos;t answer show here.</Empty>
        ) : (
          <ul className="list">
            {r.noArticle.map((q) => (
              <li key={q.id}>
                <a href={`#/chats/${q.chatId}`}>{q.question}</a>{' '}
                <span className="muted small">{day(q.at)}</span>{' '}
                {can('createArticle') ? (
                  <ActionButton
                    label="Write an article"
                    run={async () => {
                      const a = await call<{ id: string }>('createArticle', {
                        article: {
                          title: q.question.slice(0, 150),
                          body: 'Write the answer here, then publish the article.',
                          category: null,
                          tags: [],
                        },
                      });
                      go(`/help/${a.id}`);
                    }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Who is on the website

interface LiveVisitor {
  url: string;
  title: string;
  since: string;
  contactId: string | null;
  name: string | null;
}

export function LiveVisitors({ can }: { can: Can }) {
  const list = useLoad<LiveVisitor[] | null>(can('liveVisitors') ? 'liveVisitors' : null);
  useEvery(20_000, list.reload);
  if (!can('liveVisitors')) return null;
  return (
    <Card title="On your website now">
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <p className="muted">
          {list.error === null ? 'Shows once the website relay is connected in Settings.' : ''}
        </p>
      ) : list.data.length === 0 ? (
        <Empty>Nobody right now.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Who</th>
              <th>Page they are on</th>
              <th>Here since</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((v, i) => (
              <tr key={i}>
                <td>
                  {v.contactId === null ? (
                    'Visitor'
                  ) : (
                    <a href={`#/contacts/${v.contactId}`}>{v.name ?? 'Known contact'}</a>
                  )}
                </td>
                <td>
                  {v.title === '' ? v.url : v.title}
                  {v.title === '' ? null : <div className="muted small">{v.url}</div>}
                </td>
                <td>{when(v.since)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">
        Only visitors who said yes to visit tracking show here. It needs the page-visit code on your
        website.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- In one chat

interface ChatFile {
  id: string;
  messageId: string;
  name: string;
  sizeBytes: number;
  status: 'waiting' | 'ready' | 'refused';
}
export interface ChatExtras {
  language: string | null;
  teamLanguage: string;
  handedOverAt: string | null;
  handedOverWhy: 'visitor' | 'team' | 'ai' | null;
  teamText: Record<string, string>;
  files: ChatFile[];
  answers: AiAnswer[];
  lead: ChatLead | null;
}

/** The rest of a chat; the page loads it, and itself, again every 10 seconds. */
export function useChatExtras(id: string, can: Can, reloadChat: () => void) {
  const extras = useLoad<ChatExtras>(can('chatExtras') ? 'chatExtras' : null, { id });
  const settings = useLoad<SavedSettings>(can('aiAnswers') ? 'aiAnswers' : null);
  useEvery(10_000, extras.reload);
  useEvery(10_000, reloadChat);
  return {
    extras: extras.data,
    aiOn: settings.data?.on === true,
    hasModel: settings.data?.hasModel === true,
    error: extras.error,
    reload: extras.reload,
  };
}

/** Under one message: its translation, its file, and for an AI answer whether it was wrong. */
export function MessageExtras({
  id,
  extras,
  can,
  onChange,
}: {
  id: string;
  extras: ChatExtras | null;
  can: Can;
  onChange: () => void;
}) {
  const action = useAction();
  if (extras === null) return null;
  const text = extras.teamText[id];
  const file = extras.files.find((f) => f.messageId === id);
  const answer = extras.answers.find((a) => a.replyId === id);
  return (
    <>
      {text === undefined ? null : (
        <div className="translation">
          <span className="muted small">In {languageName(extras.teamLanguage)}</span>
          <p className="pre">{text}</p>
        </div>
      )}
      {file === undefined ? null : file.status === 'ready' ? (
        <p>
          <button
            type="button"
            className="link"
            disabled={!can('downloadChatFile')}
            onClick={() => {
              void action.run(() => downloadFrom('downloadChatFile', { id: file.id }, file.name));
            }}
          >
            Download {file.name}
          </button>{' '}
          <span className="muted small">{size(file.sizeBytes)}</span>
        </p>
      ) : (
        <p className="muted small">
          {file.status === 'waiting'
            ? 'SAM is collecting this file.'
            : 'SAM did not keep this file: it was not a picture or PDF, or it was gone.'}
        </p>
      )}
      {answer === undefined ? null : (
        <p className="muted small">
          {answer.sources.length === 0 ? null : <>From: {answer.sources.join(', ')}. </>}
          {answer.result === 'solved' ? 'The visitor said it helped. ' : null}
          {answer.result === 'wrong' ? 'Marked wrong. ' : null}
          {can('markAiAnswer') ? (
            <button
              type="button"
              className="link"
              onClick={() => {
                void action
                  .run(() =>
                    call('markAiAnswer', { id: answer.id, wrong: answer.result !== 'wrong' }),
                  )
                  .then(onChange);
              }}
            >
              {answer.result === 'wrong' ? 'It was right after all' : 'This answer was wrong'}
            </button>
          ) : null}
        </p>
      )}
      <ErrorNote error={action.error} />
    </>
  );
}

/** Whether the AI or a person has this chat, and what the AI suggests to send. */
export function ChatAnswerCard({
  id,
  open,
  aiOn,
  extras,
  can,
  onChange,
}: {
  id: string;
  open: boolean;
  aiOn: boolean;
  extras: ChatExtras | null;
  can: Can;
  onChange: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const action = useAction();
  if (extras === null || !open) return null;
  const suggestion = extras.answers.findLast((a) => a.status === 'suggested');
  const last = extras.answers.at(-1);
  const why = {
    visitor: 'The visitor asked for a person. The AI stays quiet in this chat.',
    ai: 'The AI could not find the answers, so it gave this chat to you and stays quiet.',
    team: 'Your team has this chat. The AI stays quiet in it.',
  };
  if (extras.handedOverWhy !== null) {
    return (
      <Card>
        <div className="row">
          <Badge tone={extras.handedOverWhy === 'team' ? 'plain' : 'warn'}>With a person</Badge>
          <span>{why[extras.handedOverWhy]}</span>
          {aiOn && can('giveChatToAi') ? (
            <ActionButton
              label="Let the AI help again"
              run={() => call('giveChatToAi', { id })}
              done={onChange}
            />
          ) : null}
        </div>
      </Card>
    );
  }
  if (!aiOn) return null;
  return (
    <Card
      title="AI answer"
      actions={
        can('takeOverChat') ? (
          <ActionButton
            label="Take over this chat"
            run={() => call('takeOverChat', { id })}
            done={onChange}
          />
        ) : null
      }
    >
      {suggestion === undefined ? (
        <p className="muted">
          {last?.status === 'waiting'
            ? 'The AI is looking at the last question.'
            : last?.status === 'no_article'
              ? 'Your articles don’t hold the answer to the last question.'
              : 'Nothing to send right now.'}
        </p>
      ) : (
        <>
          <p className="muted">
            Suggested for “{suggestion.question.slice(0, 200)}”. The visitor sees it as “AI, checked
            by our team”.
          </p>
          <Field label="Suggested answer">
            <textarea
              aria-label="Suggested answer"
              rows={4}
              maxLength={1900}
              readOnly={!can('sendAiSuggestion')}
              value={text ?? suggestion.answer ?? ''}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
          </Field>
          {suggestion.teamAnswer === null ? null : (
            <div className="translation">
              <span className="muted small">In {languageName(extras.teamLanguage)}</span>
              <p className="pre">{suggestion.teamAnswer}</p>
            </div>
          )}
          {suggestion.sources.length === 0 ? null : (
            <p className="muted small">From: {suggestion.sources.join(', ')}</p>
          )}
          <div className="row">
            {can('sendAiSuggestion') ? (
              <button
                type="button"
                className="primary"
                disabled={action.busy || text?.trim() === ''}
                onClick={() => {
                  void action
                    .run(() =>
                      call('sendAiSuggestion', {
                        id: suggestion.id,
                        ...(text === null ? {} : { text }),
                      }),
                    )
                    .then((ok) => {
                      if (ok) setText(null);
                      onChange();
                    });
                }}
              >
                Send this answer
              </button>
            ) : null}
            {can('dismissAiSuggestion') ? (
              <ActionButton
                label="Don’t use it"
                run={() => call('dismissAiSuggestion', { id: suggestion.id })}
                done={() => {
                  setText(null);
                  onChange();
                }}
              />
            ) : null}
          </div>
        </>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

/** Beside the reply box: send a file, and work across languages. */
export function ReplyTools({
  id,
  text,
  extras,
  hasModel,
  can,
  onTranslated,
  onChange,
}: {
  id: string;
  text: string;
  extras: ChatExtras | null;
  hasModel: boolean;
  can: Can;
  /** The reply in the visitor's language, to look at and send. */
  onTranslated: (translated: string) => void;
  onChange: () => void;
}) {
  const action = useAction();
  const [note, setNote] = useState<string | null>(null);
  if (extras === null) return null;
  const foreign = extras.language !== null && extras.language !== extras.teamLanguage;
  return (
    <div className="reply-tools">
      {foreign && hasModel ? (
        <div className="row">
          <span>The visitor writes in {languageName(extras.language ?? '')}.</span>
          {can('translateChat') ? (
            <ActionButton
              label="Translate their messages"
              run={() => call('translateChat', { id })}
              done={onChange}
            />
          ) : null}
          {can('translateChatReply') ? (
            <button
              type="button"
              disabled={text.trim() === '' || action.busy}
              onClick={() => {
                setNote(null);
                void action.run(async () => {
                  const t = await call<{ text: string; exact: boolean }>('translateChatReply', {
                    id,
                    text,
                  });
                  onTranslated(t.text);
                  setNote(
                    t.exact
                      ? 'Translated by the AI. Read it, then press Send.'
                      : 'Check this translation: a number or link is different from what you wrote.',
                  );
                });
              }}
            >
              Translate my reply
            </button>
          ) : null}
        </div>
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
      {can('sendChatFile') ? (
        <label className="row">
          <span>Send a picture or PDF (up to 5 MB)</span>
          <input
            type="file"
            aria-label="Send a picture or PDF"
            accept="image/png,image/jpeg,image/gif,image/webp,application/pdf"
            disabled={action.busy}
            onChange={(e) => {
              const input = e.currentTarget;
              const chosen = input.files?.[0];
              if (chosen === undefined) return;
              void action
                .run(async () => {
                  if (chosen.size > 5 * 1024 * 1024) {
                    throw new Error('The file is larger than 5 MB. Send a smaller one.');
                  }
                  await call('sendChatFile', {
                    id,
                    name: chosen.name,
                    data: await base64(chosen),
                  });
                })
                .then(() => {
                  input.value = '';
                  onChange();
                });
            }}
          />
        </label>
      ) : null}
      <ErrorNote error={action.error} />
    </div>
  );
}

// ---------------------------------------------------------------- Help articles

interface Version {
  language: string;
  title: string;
  body: string;
  updatedAt: string;
  outOfDate: boolean;
}

/** One article in more languages: readers get theirs. */
export function ArticleLanguages({ id, changed, can }: { id: string; changed: string; can: Can }) {
  const data = useLoad<{ teamLanguage: string; versions: Version[] }>(
    can('articleVersions') ? 'articleVersions' : null,
    { id },
    [changed],
  );
  const settings = useLoad<SavedSettings>(can('aiAnswers') ? 'aiAnswers' : null);
  const [draft, setDraft] = useState<{ language: string; title: string; body: string } | null>(
    null,
  );
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  if (data.data === null) return <ErrorNote error={data.error} />;
  const { versions, teamLanguage } = data.data;
  const editable = can('saveArticleVersion');
  const left = (settings.data?.languages ?? []).filter(
    (l) => l.code !== teamLanguage && !versions.some((v) => v.language === l.code),
  );
  const start = (language: string, v?: Version) => {
    setDraft({ language, title: v?.title ?? '', body: v?.body ?? '' });
    setNote(null);
  };
  return (
    <Card title="Other languages">
      <p className="muted">
        The article itself is in {languageName(teamLanguage)}. Visitors get the version in their own
        language when there is one.
      </p>
      {versions.length === 0 ? (
        <Empty>No other languages yet.</Empty>
      ) : (
        <ul className="list">
          {versions.map((v) => (
            <li key={v.language}>
              <strong>{languageName(v.language)}</strong> {v.title}{' '}
              {v.outOfDate ? <Badge tone="warn">Out of date</Badge> : null}{' '}
              <span className="muted small">changed {day(v.updatedAt)}</span>{' '}
              {editable ? (
                <>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      start(v.language, v);
                    }}
                  >
                    Edit {languageName(v.language)}
                  </button>{' '}
                  <ActionButton
                    label={`Remove ${languageName(v.language)}`}
                    confirm={`Remove the ${languageName(v.language)} version?`}
                    run={() => call('deleteArticleVersion', { id, language: v.language })}
                    done={data.reload}
                  />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {!editable || draft !== null ? null : (
        <Field label="Add a language">
          <select
            aria-label="Add a language"
            value=""
            onChange={(e) => {
              if (e.target.value !== '') start(e.target.value);
            }}
          >
            <option value="">Choose a language</option>
            {left.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {draft === null ? null : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const r = await call<{ live: boolean }>('saveArticleVersion', { id, version: draft });
              setDraft(null);
              setNote(
                r.live
                  ? 'Saved, and updated on the internet.'
                  : 'Saved. It goes online once the website relay is connected.',
              );
              data.reload();
            });
          }}
        >
          <h3>{languageName(draft.language)}</h3>
          {settings.data?.hasModel === true ? (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                setNote(null);
                void action.run(async () => {
                  const t = await call<{ title: string; body: string; exact: boolean }>(
                    'draftArticleVersion',
                    { id, language: draft.language },
                  );
                  setDraft({ language: draft.language, title: t.title, body: t.body });
                  setNote(
                    t.exact
                      ? 'A first translation by the AI. Read it and correct it before you save.'
                      : 'Check this translation: a number or link is different from the article.',
                  );
                });
              }}
            >
              {action.busy ? 'Translating…' : 'Let the AI translate it first'}
            </button>
          ) : null}
          <Field label="Translated title">
            <input
              required
              maxLength={200}
              value={draft.title}
              onChange={(e) => {
                setDraft({ ...draft, title: e.target.value });
              }}
            />
          </Field>
          <Field label="Translated answer">
            <textarea
              aria-label="Translated answer"
              required
              rows={8}
              value={draft.body}
              onChange={(e) => {
                setDraft({ ...draft, body: e.target.value });
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              Save this language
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
      )}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

/** When no article has the words typed: let the AI look for what is meant. */
export function LookByMeaning({ search, can }: { search: string; can: Can }) {
  const settings = useLoad<SavedSettings>(can('aiAnswers') ? 'aiAnswers' : null);
  const [found, setFound] = useState<{ search: string; list: { id: string; title: string }[] }>();
  const action = useAction();
  if (settings.data?.hasModel !== true || !can('articlesByMeaning')) return null;
  return (
    <div>
      <button
        type="button"
        disabled={action.busy}
        onClick={() => {
          void action.run(async () => {
            setFound({ search, list: await call('articlesByMeaning', { search }) });
          });
        }}
      >
        {action.busy ? 'Looking…' : 'Look by meaning, with the AI'}
      </button>
      {found?.search !== search ? null : found.list.length === 0 ? (
        <Empty>Nothing about that either.</Empty>
      ) : (
        <ul className="list" aria-label="Found by meaning">
          {found.list.map((a) => (
            <li key={a.id}>
              <a href={`#/help/${a.id}`}>{a.title}</a>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={action.error} />
    </div>
  );
}
