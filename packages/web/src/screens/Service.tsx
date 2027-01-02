import { BranchPick } from './Branches.js';
import { CalendarAsksCard, CalendarCard, useVideoChoices, ZoomCard } from './CalendarSync.js';
import { BlockedTimesCard } from './BlockedTimes.js';
import { useState } from 'react';
import { call, day, when } from '../api.js';
import { ActionButton, CopyBox, SpecForm, Tabs, type FieldSpec } from '../kit.js';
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

import { ownerName, useTeam } from '../owners.js';
import { SnippetPicker } from './Snippets.js';
import { KnowledgeFiles } from './KnowledgeFiles.js';
import {
  ArticleLanguages,
  ChatAnswerCard,
  LiveVisitors,
  LookByMeaning,
  MessageExtras,
  ReplyTools,
  useChatExtras,
} from './Answers.js';
import { BookingBadges, BookingMoreCard, JustBeen, type BookingExtras } from './BookingMore.js';
import { BookingResourcesCard } from './BookingResources.js';
import { LeadCard } from './FrontDesk.js';
import { OnlinePayCard } from './OnlinePay.js';
import { useWithdrawnBookings } from './Withdrawals.js';
import { say } from '../language.js';

type Can = (op: string) => boolean;

export function SupportTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'tickets', label: 'Tickets' },
        { path: 'waiting', label: 'Who still waits', show: can('whoWaits') },
        { path: 'inbox', label: 'Team inbox', show: can('inbox') },
        { path: 'chats', label: 'Website chat', show: can('chats') },
        { path: 'ai-answers', label: 'AI answers', show: can('aiAnswers') },
        { path: 'help', label: 'Help centre', show: can('articles') },
        { path: 'bookings', label: 'Bookings', show: can('bookingPages') },
        { path: 'visits', label: 'Visits', show: can('fieldJobs') },
        { path: 'team-week', label: 'Week', show: can('teamWeek') },
        { path: 'shifts', label: 'Shifts', show: can('shifts') },
        { path: 'clock', label: 'Clock', show: can('myClock') },
        { path: 'targets', label: 'Response targets', show: can('servicePolicy') },
        { path: 'ticket-kinds', label: 'Kinds of ticket', show: can('ticketTypes') },
        { path: 'ticket-templates', label: 'Templates', show: can('ticketTemplates') },
        { path: 'snippets', label: 'Snippets', show: can('snippets') },
        { path: 'equipment', label: 'Equipment', show: can('assets') },
        { path: 'time', label: 'Time', show: can('timesheet') },
        { path: 'contracts', label: 'Contracts', show: can('contracts') },
        { path: 'changes', label: 'Changes', show: can('changeRequests') },
        { path: 'status', label: 'Status page', show: can('statusPage') },
      ]}
    />
  );
}

// ---------------------------------------------------------------- Chats

interface Chat {
  id: string;
  contactId: string | null;
  visitorEmail: string | null;
  visitorName: string | null;
  page: string | null;
  status: 'open' | 'closed';
  unread: number;
  lastMessageAt: string;
}

interface ChatMessage {
  id: string;
  direction: 'in' | 'out';
  text: string;
  status: string;
  statusReason: string | null;
  createdAt: string;
}

const visitor = (c: Chat) => c.visitorName ?? c.visitorEmail ?? 'Website visitor';

export function Chats({ can }: { can: Can }) {
  const [status, setStatus] = useState('open');
  const list = useLoad<Chat[]>('chats', status === '' ? {} : { status });
  const snippet = useLoad<string | null>('chatSnippet');
  return (
    <>
      <Header title="Website chat">
        <select
          aria-label="Show chats"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="">All</option>
        </select>
      </Header>
      <SupportTabs current="chats" can={can} />
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="chats" />
      ) : list.data.length === 0 ? (
        <Empty>No chats here. Visitors write to you from the chat bubble on your website.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Visitor</th>
              <th>Page</th>
              <th>Last message</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((c) => (
              <tr key={c.id}>
                <td>
                  <a href={`#/chats/${c.id}`}>{visitor(c)}</a>
                </td>
                <td className="muted">{c.page ?? '—'}</td>
                <td>{when(c.lastMessageAt)}</td>
                <td>{c.unread > 0 ? <Badge tone="warn">{c.unread} new</Badge> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <LiveVisitors can={can} />
      <ChatHelper can={can} />
      <Card title="Chat bubble for your website">
        {snippet.data === null ? (
          <p className="muted">Connect the website relay in Settings to get the code.</p>
        ) : (
          <CopyBox label="Paste before </body> on your website" value={snippet.data} />
        )}
      </Card>
    </>
  );
}

interface ChatBot {
  on: boolean;
  fallback?: string;
  bookingPage?: string;
}

/** Instant answers for visitors: matching help articles and a booking link. */
function ChatHelper({ can }: { can: Can }) {
  const saved = useLoad<ChatBot>('chatBot');
  const pages = useLoad<{ id: string; title: string; active: boolean }[]>(
    can('bookingPages') ? 'bookingPages' : null,
  );
  const [draft, setDraft] = useState<ChatBot | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  const bot = draft ?? saved.data;
  if (bot === null) return <ErrorNote error={saved.error} />;
  const editable = can('saveChatBot');
  const change = (patch: Partial<ChatBot>) => {
    setDraft({ ...bot, ...patch });
    setNote(null);
  };
  return (
    <Card title="Instant answers">
      <p className="muted">
        Answers a visitor straight away with the help-centre articles that match their message, and
        a link to book a time when they ask to meet. It only sends those links and your own words,
        never text made up by the AI, and stays quiet once someone on the team has answered.
      </p>
      <label className="check">
        <input
          type="checkbox"
          disabled={!editable}
          checked={bot.on}
          onChange={(e) => {
            change({ on: e.target.checked });
          }}
        />
        Answer visitors straight away
      </label>
      <Field label="When nothing matches, say (first message only)">
        <input
          disabled={!editable}
          maxLength={500}
          placeholder="Thanks for your message! Someone will reply soon."
          value={bot.fallback ?? ''}
          onChange={(e) => {
            const { fallback: _f, ...rest } = bot;
            setDraft(e.target.value === '' ? rest : { ...bot, fallback: e.target.value });
            setNote(null);
          }}
        />
      </Field>
      {pages.data === null || pages.data.length === 0 ? null : (
        <Field label="Booking page to offer">
          <select
            disabled={!editable}
            value={bot.bookingPage ?? ''}
            onChange={(e) => {
              const { bookingPage: _b, ...rest } = bot;
              setDraft(e.target.value === '' ? rest : { ...bot, bookingPage: e.target.value });
              setNote(null);
            }}
          >
            <option value="">None</option>
            {pages.data.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      {editable ? (
        <button
          type="button"
          disabled={draft === null || action.busy}
          onClick={() => {
            void action.run(async () => {
              await call('saveChatBot', { ...bot });
              setDraft(null);
              setNote('Saved.');
              saved.reload();
            });
          }}
        >
          Save instant answers
        </button>
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

export function ChatPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ chat: Chat; messages: ChatMessage[] }>('chat', { id });
  const [text, setText] = useState('');
  /** What the reply was before the AI translated it. */
  const [teamText, setTeamText] = useState<string | null>(null);
  const action = useAction();
  const more = useChatExtras(id, can, data.reload);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="chat" />;
  const { chat, messages } = data.data;
  const reload = () => {
    data.reload();
    more.reload();
  };
  if (chat.unread > 0 && can('markChatRead')) void call('markChatRead', { id });
  return (
    <>
      <Header title={visitor(chat)}>
        <Badge tone={chat.status === 'open' ? 'good' : 'plain'}>{say(chat.status)}</Badge>
        {can('ticketFromChat') ? (
          <ActionButton
            label="Make a ticket"
            run={async () => {
              const t = await call<{ id: string }>('ticketFromChat', { id, ticket: {} });
              go(`/tickets/${t.id}`);
            }}
          />
        ) : null}
        {can('setChatStatus') ? (
          <ActionButton
            label={chat.status === 'open' ? 'Close chat' : 'Reopen'}
            run={() =>
              call('setChatStatus', { id, status: chat.status === 'open' ? 'closed' : 'open' })
            }
            done={data.reload}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/chats">← All chats</a>
        {chat.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${chat.contactId}`}>Open contact</a>
          </>
        )}
      </p>
      <Card>
        <ol className="chat">
          {messages.map((m) => (
            <li key={m.id} className={m.direction === 'in' ? 'in' : 'out'}>
              <p className="pre">{m.text}</p>
              <MessageExtras id={m.id} extras={more.extras} can={can} onChange={more.reload} />
              <span className="muted small">
                {when(m.createdAt)}
                {m.direction === 'out' && m.status !== 'sent' ? ` · ${m.status}` : ''}
              </span>
            </li>
          ))}
        </ol>
        {can('replyToChat') ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(() =>
                  call('replyToChat', { id, text, ...(teamText === null ? {} : { teamText }) }),
                )
                .then((ok) => {
                  if (ok) {
                    setText('');
                    setTeamText(null);
                  }
                  reload();
                });
            }}
          >
            <input
              aria-label="Reply"
              placeholder="Write a reply"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (e.target.value === '') setTeamText(null);
              }}
            />
            <SnippetPicker
              can={can}
              contactId={chat.contactId}
              onPick={(t) => {
                setText(text.trim() === '' ? t : `${text.trimEnd()} ${t}`);
              }}
            />
            <button type="submit" className="primary" disabled={text.trim() === '' || action.busy}>
              Send
            </button>
          </form>
        ) : null}
        <ErrorNote error={action.error ?? more.error} />
        <ReplyTools
          id={id}
          text={text}
          extras={more.extras}
          hasModel={more.hasModel}
          can={can}
          onTranslated={(translated) => {
            setTeamText(text);
            setText(translated);
          }}
          onChange={reload}
        />
      </Card>
      <ChatAnswerCard
        id={id}
        open={chat.status === 'open'}
        aiOn={more.aiOn}
        extras={more.extras}
        can={can}
        onChange={reload}
      />
      <LeadCard lead={more.extras?.lead ?? null} />
    </>
  );
}

// ---------------------------------------------------------------- Help centre

interface Article {
  id: string;
  slug: string;
  title: string;
  body: string;
  category: string | null;
  tags: string[];
  status: 'draft' | 'published';
  helpfulYes: number;
  helpfulNo: number;
  views: number;
  updatedAt: string;
}

const ARTICLE_FIELDS: FieldSpec[] = [
  { key: 'title', label: 'Question or title', required: true, wide: true },
  { key: 'category', label: 'Category' },
  { key: 'tags', label: 'Tags (comma separated)' },
  { key: 'body', label: 'Answer', type: 'textarea', required: true },
];

const articleInput = (v: Record<string, unknown>) => ({
  title: v.title,
  body: v.body,
  category: typeof v.category === 'string' ? v.category : null,
  tags:
    typeof v.tags === 'string'
      ? v.tags
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t !== '')
      : [],
});

export function HelpCentre({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const list = useLoad<Article[]>(
    'articles',
    search.trim() === '' ? {} : { search: search.trim() },
  );
  const address = useLoad<string | null>('helpCentreAddress');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Help centre">
        <input
          type="search"
          aria-label="Search articles"
          placeholder="Search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        {can('createArticle') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New article
          </button>
        ) : null}
      </Header>
      <SupportTabs current="help" can={can} />
      <p className="muted">
        Answers your customers can read themselves. The local AI also uses them to draft ticket
        replies.
        {address.data === null ? '' : ` Live at ${address.data}`}
      </p>
      {adding ? (
        <Card title="New article">
          <SpecForm
            specs={ARTICLE_FIELDS}
            submit="Save article"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (v) => {
              const a = await call<Article>('createArticle', { article: articleInput(v) });
              go(`/help/${a.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="articles" />
      ) : list.data.length === 0 ? (
        <>
          <Empty>No articles {search === '' ? 'yet' : 'match'}.</Empty>
          {search.trim() === '' ? null : <LookByMeaning search={search.trim()} can={can} />}
        </>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Article</th>
              <th>Category</th>
              <th>State</th>
              <th>Views</th>
              <th>Helpful</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((a) => (
              <tr key={a.id}>
                <td>
                  <a href={`#/help/${a.id}`}>{a.title}</a>
                </td>
                <td>{a.category ?? '—'}</td>
                <td>
                  <Badge tone={a.status === 'published' ? 'good' : 'plain'}>{say(a.status)}</Badge>
                </td>
                <td>{a.views}</td>
                <td>
                  👍 {a.helpfulYes} 👎 {a.helpfulNo}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <KnowledgeFiles can={can} />
    </>
  );
}

export function ArticlePage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<Article>('article', { id });
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="article" />;
  const a = data.data;
  return (
    <>
      <Header title={a.title}>
        <Badge tone={a.status === 'published' ? 'good' : 'plain'}>{say(a.status)}</Badge>
        {can('updateArticle') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('publishArticle') ? (
          <ActionButton
            primary={a.status !== 'published'}
            label={a.status === 'published' ? 'Unpublish' : 'Publish'}
            run={async () => {
              const r = await call<{ live: boolean }>('publishArticle', {
                id,
                published: a.status !== 'published',
              });
              setNote(
                r.live
                  ? 'Updated on the internet.'
                  : 'Saved. It goes online once the website relay is connected.',
              );
            }}
            done={data.reload}
          />
        ) : null}
        {can('deleteArticle') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete "${a.title}"?`}
            run={() => call('deleteArticle', { id })}
            done={() => {
              go('/help');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/help">← Help centre</a>
      </p>
      {note === null ? null : <p role="status">{note}</p>}
      {editing ? (
        <Card title="Edit article">
          <SpecForm
            specs={ARTICLE_FIELDS}
            initial={{
              title: a.title,
              body: a.body,
              category: a.category ?? '',
              tags: a.tags.join(', '),
            }}
            submit="Save article"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (v) => {
              await call('updateArticle', { id, patch: articleInput(v) });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card>
          <p className="pre">{a.body}</p>
          <p className="muted">
            {a.category ?? 'No category'} · {a.tags.join(', ') || 'no tags'} · changed{' '}
            {day(a.updatedAt)}
          </p>
        </Card>
      )}
      <ArticleLanguages id={id} changed={a.updatedAt} can={can} />
    </>
  );
}

// ---------------------------------------------------------------- Bookings

interface BookingPage {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  durationMinutes: number;
  bufferMinutes: number;
  noticeMinutes: number;
  daysAhead: number;
  availability: { days: number[]; start: string; end: string } | null;
  location: string | null;
  video: 'calendar' | 'zoom' | null;
  active: boolean;
  hostIds: string[];
  dailyLimit: number | null;
  capacity: number;
  remindMinutes: number | null;
  remindBy: 'email' | 'text' | 'both';
  chooseHost: boolean;
  formId: string | null;
}

interface Booking {
  id: string;
  title: string;
  name: string;
  email: string;
  note: string | null;
  startsAt: string;
  endsAt: string;
  status: 'confirmed' | 'cancelled';
  clash: boolean;
  notifyError: string | null;
  remindError: string | null;
  contactId: string | null;
  hostId: string | null;
  seriesId: string | null;
  answers: Record<string, string>;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function BookingPageForm({
  initial,
  onSave,
  onCancel,
}: {
  initial?: BookingPage;
  onSave: (page: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const [days, setDays] = useState<number[]>(initial?.availability?.days ?? [1, 2, 3, 4, 5]);
  const [start, setStart] = useState(initial?.availability?.start ?? '09:00');
  const [end, setEnd] = useState(initial?.availability?.end ?? '17:00');
  const [hosts, setHosts] = useState<string[]>(initial?.hostIds ?? []);
  const [chooseHost, setChooseHost] = useState(initial?.chooseHost ?? false);
  const forms = useLoad<{ id: string; name: string }[]>('forms');
  const team = useTeam();
  const video = useVideoChoices(initial?.video ?? null);
  return (
    <SpecForm
      specs={[
        { key: 'title', label: 'Name of the meeting', required: true },
        { key: 'durationMinutes', label: 'Length (minutes)', type: 'number', required: true },
        { key: 'bufferMinutes', label: 'Break between meetings (minutes)', type: 'number' },
        { key: 'noticeMinutes', label: 'Earliest booking, minutes from now', type: 'number' },
        { key: 'daysAhead', label: 'Bookable up to (days ahead)', type: 'number' },
        {
          key: 'capacity',
          label: 'People who can book the same time (1, or more for a class)',
          type: 'number',
        },
        {
          key: 'dailyLimit',
          label: 'Most bookings in one day (empty for no limit)',
          type: 'number',
        },
        {
          key: 'remindMinutes',
          label: 'Remind people',
          type: 'select',
          options: [
            { value: '60', label: '1 hour before' },
            { value: '120', label: '2 hours before' },
            { value: '1440', label: '1 day before' },
            { value: '2880', label: '2 days before' },
            { value: '10080', label: '1 week before' },
          ],
        },
        {
          key: 'remindBy',
          label: 'Send the reminder by',
          type: 'select',
          required: true,
          options: [
            { value: 'email', label: 'Email' },
            { value: 'text', label: 'Text, or email if a text can’t go' },
            { value: 'both', label: 'Email and text' },
          ],
        },
        { key: 'location', label: 'Where (address or video link)' },
        ...(video.length === 0
          ? []
          : [
              {
                key: 'video',
                label: 'New video link for each booking',
                type: 'select' as const,
                options: video,
              },
            ]),
        {
          key: 'formId',
          label: 'Questions to ask when booking (one of your forms)',
          type: 'select',
          options: (forms.data ?? []).map((f) => ({ value: f.id, label: f.name })),
        },
        { key: 'description', label: 'Description', type: 'textarea' },
      ]}
      initial={{
        formId: initial?.formId ?? '',
        title: initial?.title ?? '',
        durationMinutes: String(initial?.durationMinutes ?? 30),
        bufferMinutes: String(initial?.bufferMinutes ?? 0),
        noticeMinutes: String(initial?.noticeMinutes ?? 240),
        daysAhead: String(initial?.daysAhead ?? 30),
        capacity: String(initial?.capacity ?? 1),
        dailyLimit: String(initial?.dailyLimit ?? ''),
        remindMinutes: String(initial === undefined ? 1440 : (initial.remindMinutes ?? '')),
        remindBy: initial?.remindBy ?? 'email',
        location: initial?.location ?? '',
        video: initial?.video ?? '',
        description: initial?.description ?? '',
      }}
      submit="Save booking page"
      onCancel={onCancel}
      onSubmit={(v) =>
        onSave({
          ...v,
          location: v.location ?? null,
          video: v.video ?? null,
          description: v.description ?? null,
          dailyLimit: v.dailyLimit ?? null,
          remindMinutes: v.remindMinutes === undefined ? null : Number(v.remindMinutes),
          availability: { days: [...days].sort(), start, end },
          hostIds: hosts,
          chooseHost: chooseHost && hosts.length > 0,
          formId: v.formId ?? null,
        })
      }
    >
      <p className="muted wide">
        In a class, each person counts as one booking. Reminders by text go only to people who
        agreed to texts, once Twilio is connected in Settings.
      </p>
      {team.members.length < 2 ? null : (
        <div className="wide">
          <span>Who takes these bookings (shared out in turn; none means anyone)</span>
          <div className="row">
            {team.members.map((m) => (
              <label key={m.id} className="check">
                <input
                  type="checkbox"
                  checked={hosts.includes(m.id)}
                  onChange={(e) => {
                    setHosts(e.target.checked ? [...hosts, m.id] : hosts.filter((x) => x !== m.id));
                  }}
                />
                {m.name}
              </label>
            ))}
          </div>
          {hosts.length === 0 ? null : (
            <label className="check">
              <input
                type="checkbox"
                checked={chooseHost}
                onChange={(e) => {
                  setChooseHost(e.target.checked);
                }}
              />
              Customers choose who they book
            </label>
          )}
        </div>
      )}
      <div className="wide">
        <span>Days and hours</span>
        <div className="row">
          {DAYS.map((d, i) => (
            <label key={d} className="check">
              <input
                type="checkbox"
                checked={days.includes(i)}
                onChange={(e) => {
                  setDays(e.target.checked ? [...days, i] : days.filter((x) => x !== i));
                }}
              />
              {d}
            </label>
          ))}
          <input
            aria-label="From"
            type="time"
            value={start}
            onChange={(e) => {
              setStart(e.target.value);
            }}
          />
          <input
            aria-label="Until"
            type="time"
            value={end}
            onChange={(e) => {
              setEnd(e.target.value);
            }}
          />
        </div>
      </div>
    </SpecForm>
  );
}

export function Bookings({ can }: { can: Can }) {
  const pages = useLoad<BookingPage[]>('bookingPages');
  const bookings = useLoad<Booking[]>('bookings', { status: 'confirmed' });
  const extras = useLoad<BookingExtras>(can('bookingExtras') ? 'bookingExtras' : null);
  const [repeating, setRepeating] = useState<string | null>(null);
  const [repeated, setRepeated] = useState<string | null>(null);
  const again = bookings.data?.find((b) => b.id === repeating);
  const withdrawn = useWithdrawnBookings(can);
  const feeds = useLoad<string[]>(can('calendarFeeds') ? 'calendarFeeds' : null);
  const [adding, setAdding] = useState(false);
  const team = useTeam();
  const [feedText, setFeedText] = useState<string | null>(null);
  const action = useAction();
  return (
    <>
      <Header title="Bookings">
        {can('createBookingPage') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New booking page
          </button>
        ) : null}
      </Header>
      <SupportTabs current="bookings" can={can} />
      {adding ? (
        <Card title="New booking page">
          <BookingPageForm
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (page) => {
              const p = await call<BookingPage>('createBookingPage', { page });
              go(`/bookings/${p.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={pages.error ?? bookings.error} />
      <CalendarAsksCard can={can} settled={bookings.reload} />
      <Card title="Coming up">
        {bookings.data === null ? (
          <Loading what="bookings" />
        ) : bookings.data.length === 0 ? (
          <Empty>No bookings coming up.</Empty>
        ) : (
          <table className="table">
            <tbody>
              {bookings.data.map((b) => (
                <tr key={b.id}>
                  <td>{when(b.startsAt)}</td>
                  <td>
                    {b.title} with{' '}
                    {b.contactId === null ? (
                      b.name
                    ) : (
                      <a href={`#/contacts/${b.contactId}`}>{b.name}</a>
                    )}
                    {b.hostId === null ? null : (
                      <span className="muted"> · {ownerName(team, b.hostId)}</span>
                    )}
                    {withdrawn.has(b.id) ? <Badge tone="warn">customer withdrew</Badge> : null}
                    <BookingBadges id={b.id} extras={extras.data} />
                    {b.clash ? <Badge tone="bad">clashes with your calendar</Badge> : null}
                    {Object.keys(b.answers).length === 0 ? null : (
                      <ul className="plain muted small">
                        {Object.entries(b.answers).map(([question, answer]) => (
                          <li key={question}>
                            {question}: {answer}
                          </li>
                        ))}
                      </ul>
                    )}
                    {b.remindError === null ? null : (
                      <Badge tone="warn">reminder not sent: {b.remindError}</Badge>
                    )}
                  </td>
                  <td className="row">
                    {can('fieldJobFromBooking') ? (
                      <ActionButton
                        label="Make it a visit"
                        run={async () => {
                          const v = await call<{ id: string }>('fieldJobFromBooking', {
                            bookingId: b.id,
                          });
                          go(`/visits/${v.id}`);
                        }}
                      />
                    ) : null}
                    {can('repeatBooking') && b.seriesId === null ? (
                      <button
                        type="button"
                        onClick={() => {
                          setRepeating(repeating === b.id ? null : b.id);
                        }}
                      >
                        Repeat
                      </button>
                    ) : null}
                    {can('cancelBookingAndLater') && b.seriesId !== null ? (
                      <ActionButton
                        label="Cancel this and later"
                        confirm={`Cancel this and all later repeats of ${b.name}'s booking? They get an email for each.`}
                        run={() => call('cancelBookingAndLater', { id: b.id })}
                        done={bookings.reload}
                      />
                    ) : null}
                    {can('cancelBooking') ? (
                      <ActionButton
                        label="Cancel"
                        confirm={`Cancel ${b.name}'s booking? They get an email.`}
                        run={() => call('cancelBooking', { id: b.id })}
                        done={bookings.reload}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <JustBeen extras={extras.data} can={can} changed={extras.reload} />
      {again === undefined ? null : (
        <Card title={`Repeat ${again.name}, ${when(again.startsAt)}`}>
          <SpecForm
            key={again.id}
            specs={[
              {
                key: 'how',
                label: 'How often',
                type: 'select',
                required: true,
                options: [
                  { value: 'week 1', label: 'Every week' },
                  { value: 'week 2', label: 'Every 2 weeks' },
                  { value: 'week 4', label: 'Every 4 weeks' },
                  { value: 'month 1', label: 'Every month' },
                ],
              },
              { key: 'until', label: 'Until', type: 'date', required: true },
            ]}
            initial={{ how: 'week 1' }}
            submit="Book the repeats"
            onCancel={() => {
              setRepeating(null);
            }}
            onSubmit={async (v) => {
              const [unit, every] = String(v.how).split(' ');
              const r = await call<{ made: number; skipped: string[] }>('repeatBooking', {
                id: again.id,
                repeat: { unit, every: Number(every), until: v.until },
              });
              setRepeated(
                `${String(r.made)} more booked.` +
                  (r.skipped.length === 0
                    ? ''
                    : ` Not free, so not booked: ${r.skipped.map((x) => when(x)).join('; ')}.`),
              );
              setRepeating(null);
              bookings.reload();
            }}
          />
        </Card>
      )}
      {repeated === null ? null : <p role="status">{repeated}</p>}
      <Card title="Booking pages">
        {pages.data === null ? null : pages.data.length === 0 ? (
          <Empty>No booking pages yet. Customers pick a free time from one.</Empty>
        ) : (
          <ul className="plain">
            {pages.data.map((p) => (
              <li key={p.id}>
                <a href={`#/bookings/${p.id}`}>{p.title}</a>{' '}
                <span className="muted">
                  {p.durationMinutes} min · /{p.slug}
                  {p.capacity > 1 ? ` · class of ${String(p.capacity)}` : ''}
                  {p.dailyLimit === null ? '' : ` · at most ${String(p.dailyLimit)} a day`}
                </span>{' '}
                {p.active ? null : <Badge>off</Badge>}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <BlockedTimesCard can={can} />
      {feeds.data === null ? null : (
        <Card title="Your calendars">
          <p className="muted">
            Paste your calendar's private address (iCal/ICS link from Google, Outlook or Apple) so
            busy times are never offered.
          </p>
          <textarea
            aria-label="Calendar links"
            rows={3}
            placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
            value={feedText ?? feeds.data.join('\n')}
            onChange={(e) => {
              setFeedText(e.target.value);
            }}
          />
          <div className="row">
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                const urls = (feedText ?? '')
                  .split('\n')
                  .map((u) => u.trim())
                  .filter((u) => u !== '');
                void action
                  .run(() => call('saveCalendarFeeds', { urls }))
                  .then((ok) => {
                    if (ok) {
                      setFeedText(null);
                      feeds.reload();
                    }
                  });
              }}
            >
              Save calendars
            </button>
          </div>
          <ErrorNote error={action.error} />
        </Card>
      )}
      {can('saveCalendar') ? <CalendarCard /> : null}
      {can('saveZoom') ? <ZoomCard /> : null}
    </>
  );
}

export function BookingPageView({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    page: BookingPage;
    slots: { start: string; end: string; left?: number }[];
    address: string | null;
  }>('bookingPage', { id });
  const [editing, setEditing] = useState(false);
  const [booking, setBooking] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="booking page" />;
  const { page, slots, address } = data.data;
  return (
    <>
      <Header title={page.title}>
        {can('updateBookingPage') ? (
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
              label={page.active ? 'Turn off' : 'Turn on'}
              run={() => call('updateBookingPage', { id, patch: { active: !page.active } })}
              done={data.reload}
            />
          </>
        ) : null}
        {can('deleteBookingPage') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete "${page.title}"? Existing bookings stay.`}
            run={() => call('deleteBookingPage', { id })}
            done={() => {
              go('/bookings');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/bookings">← Bookings</a>
      </p>
      {editing ? (
        <Card title="Edit booking page">
          <BookingPageForm
            initial={page}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await call('updateBookingPage', { id, patch });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : null}
      {address === null ? (
        <p className="muted">The booking link appears once the website relay is connected.</p>
      ) : (
        <CopyBox label="Booking link for customers" value={address} />
      )}
      {can('onlinePay') ? <OnlinePayCard target={{ pageId: page.id }} can={can} /> : null}
      <BranchPick kind="page" id={page.id} can={can} done={data.reload} />
      {can('bookingMore') ? (
        <BookingMoreCard pageId={page.id} can={can} onChanged={data.reload} />
      ) : null}
      {can('bookingResources') ? (
        <BookingResourcesCard pageId={page.id} can={can} onChanged={data.reload} />
      ) : null}
      <Card title="Free times">
        {slots.length === 0 ? (
          <Empty>No free times in the coming days.</Empty>
        ) : (
          <div className="slots">
            {slots.map((s) => (
              <button
                key={s.start}
                type="button"
                className={booking === s.start ? 'primary' : undefined}
                onClick={() => {
                  setBooking(s.start);
                  setDone(null);
                }}
              >
                {when(s.start)}
                {s.left === undefined ? null : ` · ${String(s.left)} left`}
              </button>
            ))}
          </div>
        )}
        {booking === null || !can('book') ? null : (
          <SpecForm
            key={booking}
            specs={[
              { key: 'name', label: 'Customer name', required: true },
              { key: 'email', label: 'Customer email', type: 'email', required: true },
              { key: 'note', label: 'Note' },
            ]}
            submit={`Book ${when(booking)}`}
            onSubmit={async (v) => {
              await call('book', { booking: { page: page.id, start: booking, ...v } });
              setDone(`Booked ${when(booking)}. The invitation email goes out shortly.`);
              setBooking(null);
              data.reload();
            }}
          />
        )}
        {done === null ? null : <p role="status">{done}</p>}
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Response targets

type Policy = Record<
  'urgent' | 'high' | 'normal' | 'low',
  { firstResponseHours: number; resolutionHours: number }
>;

export function Targets({ can }: { can: Can }) {
  const policy = useLoad<Policy>('servicePolicy');
  const late =
    useLoad<{ id: string; number: number; subject: string; priority: string }[]>('lateTickets');
  const [saved, setSaved] = useState(false);
  if (policy.error !== null) return <ErrorNote error={policy.error} />;
  if (policy.data === null) return <Loading what="targets" />;
  const p = policy.data;
  const levels = ['urgent', 'high', 'normal', 'low'] as const;
  const specs: FieldSpec[] = levels.flatMap((l) => [
    {
      key: `${l}.first`,
      label: `${l}: first reply within (hours)`,
      type: 'number' as const,
      required: true,
    },
    {
      key: `${l}.done`,
      label: `${l}: solved within (hours)`,
      type: 'number' as const,
      required: true,
    },
  ]);
  return (
    <>
      <Header title="Response targets" />
      <SupportTabs current="targets" can={can} />
      <Card title="Late tickets">
        {late.data === null || late.data.length === 0 ? (
          <Empty>Nothing is late.</Empty>
        ) : (
          <ul className="plain">
            {late.data.map((t) => (
              <li key={t.id}>
                <a href={`#/tickets/${t.id}`}>
                  #{t.number} {t.subject}
                </a>{' '}
                <Badge tone="bad">{say(t.priority)}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Targets by priority">
        <p className="muted">Counted in your business hours. Late tickets show on Home and here.</p>
        <SpecForm
          specs={specs}
          initial={Object.fromEntries(
            levels.flatMap((l) => [
              [`${l}.first`, String(p[l].firstResponseHours)],
              [`${l}.done`, String(p[l].resolutionHours)],
            ]),
          )}
          submit="Save targets"
          onSubmit={async (v) => {
            const policyIn = Object.fromEntries(
              levels.map((l) => [
                l,
                {
                  firstResponseHours: Number(v[`${l}.first`]),
                  resolutionHours: Number(v[`${l}.done`]),
                },
              ]),
            );
            await call('saveServicePolicy', { policy: policyIn });
            setSaved(true);
            late.reload();
          }}
        >
          {saved ? <p className="muted">Saved.</p> : null}
        </SpecForm>
      </Card>
      <OpenTimes can={can} />
      {can('saveTicketRules') ? <TicketRules /> : null}
    </>
  );
}

interface ClosedDay {
  date: string;
  name: string;
}

interface OpeningHours {
  days: number[];
  start: string;
  end: string;
}
interface OpenAndClosed {
  days: ClosedDay[];
  hasHours: boolean;
  /** Missing: always open. */
  hours?: OpeningHours;
}

/** When the business is open, and the days off. They load together: one explains the other. */
function OpenTimes({ can }: { can: Can }) {
  const list = useLoad<OpenAndClosed>('closedDays');
  return (
    <>
      {list.data === null ? null : (
        <OpenHours
          key={JSON.stringify(list.data.hours ?? null)}
          hours={list.data.hours ?? null}
          can={can}
          saved={list.reload}
        />
      )}
      <ClosedDays list={list} can={can} />
    </>
  );
}

/** Business hours: response targets count only the time inside them. */
function OpenHours({
  hours,
  can,
  saved,
}: {
  hours: OpeningHours | null;
  can: Can;
  saved: () => void;
}) {
  const [always, setAlways] = useState(hours === null);
  const [days, setDays] = useState(hours?.days ?? [1, 2, 3, 4, 5]);
  const [start, setStart] = useState(hours?.start ?? '09:00');
  const [end, setEnd] = useState(hours?.end ?? '17:00');
  const action = useAction();
  const locked = !can('saveBusinessHours');
  return (
    <Card title="Business hours">
      <p className="muted">
        {hours === null
          ? 'Not set: your targets count day and night, every day.'
          : 'Your targets count only the time inside these hours.'}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action
            .run(() =>
              call('saveBusinessHours', {
                hours: always ? null : { days: [...days].sort(), start, end },
              }),
            )
            .then((ok) => {
              if (ok) saved();
            });
        }}
      >
        <label className="check">
          <input
            type="checkbox"
            checked={always}
            disabled={locked}
            onChange={(e) => {
              setAlways(e.target.checked);
            }}
          />
          Always open
        </label>
        {always ? null : (
          <div className="row">
            {DAYS.map((d, i) => (
              <label key={d} className="check">
                <input
                  type="checkbox"
                  checked={days.includes(i)}
                  disabled={locked}
                  onChange={(e) => {
                    setDays(e.target.checked ? [...days, i] : days.filter((x) => x !== i));
                  }}
                />
                {d}
              </label>
            ))}
            <input
              aria-label="Opens at"
              type="time"
              required
              disabled={locked}
              value={start}
              onChange={(e) => {
                setStart(e.target.value);
              }}
            />
            <input
              aria-label="Closes at"
              type="time"
              required
              disabled={locked}
              value={end}
              onChange={(e) => {
                setEnd(e.target.value);
              }}
            />
          </div>
        )}
        <ErrorNote error={action.error} />
        {locked ? null : (
          <button
            type="submit"
            className="primary"
            disabled={action.busy || (!always && days.length === 0)}
          >
            Save business hours
          </button>
        )}
      </form>
    </Card>
  );
}

/** Holidays and other days off: nobody can book them, and targets skip them. */
function ClosedDays({
  list,
  can,
}: {
  list: { data: OpenAndClosed | null; error: string | null; reload: () => void };
  can: Can;
}) {
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const action = useAction();
  const days = [...(list.data?.days ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  const save = (next: ClosedDay[]) =>
    action
      .run(() => call('saveClosedDays', { days: next }))
      .then((ok) => {
        if (ok) list.reload();
        return ok;
      });
  return (
    <Card title="Closed days">
      <p className="muted">
        Holidays and other days off. Customers can not book a time on them.{' '}
        {list.data?.hasHours === false
          ? 'Your business hours are not set, so every minute counts towards your targets, on closed days too.'
          : 'Time on them does not count towards your targets.'}
      </p>
      {can('saveClosedDays') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void save([...days, { date, name }]).then((ok) => {
              if (ok) {
                setDate('');
                setName('');
              }
            });
          }}
        >
          <input
            type="date"
            aria-label="Closed on"
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
            }}
          />
          <input
            aria-label="Why you are closed"
            placeholder="Such as New Year’s Day"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          <button type="submit" disabled={date === '' || name.trim() === '' || action.busy}>
            Add closed day
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? list.error} />
      {list.data !== null && days.length === 0 ? <Empty>No closed days yet.</Empty> : null}
      <ul className="plain">
        {days.map((d) => (
          <li key={d.date} className="row">
            <strong>{day(d.date)}</strong> {d.name}
            {can('saveClosedDays') ? (
              <button
                type="button"
                className="link"
                aria-label={`Remove ${d.name}`}
                disabled={action.busy}
                onClick={() => {
                  void save(days.filter((x) => x.date !== d.date));
                }}
              >
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

interface TicketRule {
  name?: string;
  words?: string[] | undefined;
  channels?: string[] | undefined;
  priorities?: string[] | undefined;
  userIds: string[];
}

/** Who new tickets go to: the first rule that fits decides; several people take turns. */
function TicketRules() {
  const team = useTeam();
  const loaded = useLoad<TicketRule[]>('ticketRules');
  const [edited, setEdited] = useState<TicketRule[] | null>(null);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const rules = edited ?? loaded.data ?? [];
  const change = (i: number, patch: Partial<TicketRule>) => {
    setSaved(false);
    setEdited(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  const one = (v: string) => (v === '' ? undefined : [v]);
  return (
    <Card title="Who gets new tickets">
      <p className="muted">
        New tickets from email, chat, forms and the portal go to the first rule that fits. Tick more
        than one person and they take turns. No rule fits: the ticket stays unassigned.
      </p>
      {rules.map((r, i) => (
        <div className="row filter-row" key={i}>
          <input
            aria-label={`Rule ${String(i + 1)} words`}
            placeholder="Words, e.g. refund, invoice (empty: any)"
            value={(r.words ?? []).join(', ')}
            onChange={(e) => {
              const words = e.target.value
                .split(',')
                .map((w) => w.trim())
                .filter((w) => w !== '');
              change(i, { words: words.length === 0 ? undefined : words });
            }}
          />
          <select
            aria-label={`Rule ${String(i + 1)} channel`}
            value={r.channels?.[0] ?? ''}
            onChange={(e) => {
              change(i, { channels: one(e.target.value) });
            }}
          >
            <option value="">From anywhere</option>
            {['email', 'chat', 'form', 'sms', 'phone', 'manual'].map((c) => (
              <option key={c} value={c}>
                By {c}
              </option>
            ))}
          </select>
          <select
            aria-label={`Rule ${String(i + 1)} priority`}
            value={r.priorities?.[0] ?? ''}
            onChange={(e) => {
              change(i, { priorities: one(e.target.value) });
            }}
          >
            <option value="">Any priority</option>
            {['urgent', 'high', 'normal', 'low'].map((p) => (
              <option key={p} value={p}>
                {say(p)}
              </option>
            ))}
          </select>
          {team.members.map((m) => (
            <label key={m.id} className="check">
              <input
                type="checkbox"
                checked={r.userIds.includes(m.id)}
                onChange={(e) => {
                  change(i, {
                    userIds: e.target.checked
                      ? [...r.userIds, m.id]
                      : r.userIds.filter((id) => id !== m.id),
                  });
                }}
              />
              {m.name}
            </label>
          ))}
          <button
            type="button"
            aria-label={`Remove rule ${String(i + 1)}`}
            onClick={() => {
              setEdited(rules.filter((_, j) => j !== i));
            }}
          >
            ✕
          </button>
        </div>
      ))}
      <div className="row">
        <button
          type="button"
          onClick={() => {
            setEdited([...rules, { userIds: [] }]);
          }}
        >
          Add a rule
        </button>
        <button
          type="button"
          className="primary"
          disabled={action.busy || edited === null}
          onClick={() => {
            void action
              .run(() => call('saveTicketRules', { rules }))
              .then((ok) => {
                if (ok) {
                  setEdited(null);
                  setSaved(true);
                  loaded.reload();
                }
              });
          }}
        >
          Save rules
        </button>
        {saved ? <span role="status">Saved.</span> : null}
      </div>
      <ErrorNote error={action.error ?? loaded.error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Portal (on a contact's page)

interface PortalLink {
  id: string;
  url: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

/** Files the customer sent that are not among their files (yet). */
function PortalUploads({ contactId, can }: { contactId: string; can: Can }) {
  const sent = useLoad<{ id: string; name: string; status: string; at: string }[]>(
    can('portalUploads') ? 'portalUploads' : null,
    { contactId },
  );
  const missing = (sent.data ?? []).filter((u) => u.status !== 'ready');
  if (missing.length === 0) return null;
  return (
    <ul className="plain">
      {missing.map((u) => (
        <li key={u.id}>
          {u.name}, sent {day(u.at)}:{' '}
          {u.status === 'waiting'
            ? 'on its way to you'
            : 'not kept, because it was not a picture or PDF, or was gone'}
        </li>
      ))}
    </ul>
  );
}

export function PortalCard({ contactId, can }: { contactId: string; can: Can }) {
  const links = useLoad<PortalLink[]>('portalLinks', { contactId });
  const open = useLoad<string[] | null>(can('portalOpenFields') ? 'portalOpenFields' : null);
  const [note, setNote] = useState<string | null>(null);
  if (links.error !== null) return <ErrorNote error={links.error} />;
  const live = (links.data ?? []).filter(
    (l) => l.revokedAt === null && l.expiresAt > new Date().toISOString(),
  );
  return (
    <Card title="Customer portal">
      <p className="muted">
        A private link where this customer sees only their own tickets, invoices, quotes, plans and
        the files you tick “In their portal”. They can pay, accept, write to you and send you files.
      </p>
      {open.data === null ? null : (
        <p className="muted">
          They can also read these fields: {open.data.join(', ')}. Your notes are never shown.
        </p>
      )}
      <PortalUploads contactId={contactId} can={can} />
      {live.map((l) => (
        <div key={l.id} className="row">
          {l.url === null ? (
            <span className="muted">Link made; it works once the website relay is connected.</span>
          ) : (
            <CopyBox label={`Link (until ${day(l.expiresAt)})`} value={l.url} />
          )}
          {can('revokePortalLink') ? (
            <ActionButton
              label="Stop this link"
              run={() => call('revokePortalLink', { id: l.id })}
              done={links.reload}
            />
          ) : null}
        </div>
      ))}
      <div className="row">
        {can('createPortalLink') ? (
          <ActionButton
            label="Make a link"
            run={() => call('createPortalLink', { contactId })}
            done={links.reload}
          />
        ) : null}
        {can('sendPortalLink') ? (
          <ActionButton
            label="Email them a link"
            run={async () => {
              const m = await call<{ status: string; statusReason: string | null }>(
                'sendPortalLink',
                { contactId },
              );
              setNote(
                m.status === 'sent' ? 'Link emailed.' : `Not sent: ${m.statusReason ?? m.status}`,
              );
            }}
            done={links.reload}
          />
        ) : null}
      </div>
      {note === null ? null : <p role="status">{note}</p>}
    </Card>
  );
}
