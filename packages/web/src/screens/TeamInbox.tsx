import { useEffect, useState } from 'react';
import { AiDraftButton } from './AiDraft.js';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { OwnerFilter, ownerName, OwnerSelect, useTeam } from '../owners.js';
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
import { TextAiCard } from './FrontDesk.js';
import { SupportTabs } from './Service.js';
import { SocialAnswer } from './Social.js';
import { SnippetPicker } from './Snippets.js';
import { HeldTexts, TextAnswer, type TextDetails, TextPictures } from './Texts.js';

type Can = (op: string) => boolean;

interface Conversation {
  id: string;
  contactId: string | null;
  contactName: string;
  channel: 'email' | 'sms' | 'whatsapp' | 'facebook' | 'instagram' | 'telegram';
  mailboxName: string | null;
  subject: string;
  assigneeId: string | null;
  status: 'open' | 'done';
  unread: number;
  ticketId: string | null;
  lastMessageAt: string;
  preview: string;
}

interface Message {
  id: string;
  kind: 'in' | 'out' | 'note';
  from: string;
  to: string[];
  cc: string[];
  body: string;
  attachments: string[];
  author: string | null;
  problem: string | null;
  createdAt: string;
}

interface Held {
  id: string;
  reason: 'not_checked' | 'no_contact';
  sender: string;
  kind: 'in' | 'out';
  contactAddress: string | null;
  subject: string;
  body: string;
  sentAt: string;
}

const STEP = 50;

/** All email and texts with customers in one place: whose it is, what is new and what is done. */
export function TeamInbox({ can }: { can: Can }) {
  const team = useTeam();
  const [status, setStatus] = useState('open');
  const [owner, setOwner] = useState('');
  const [channel, setChannel] = useState('');
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(STEP);
  const list = useLoad<{ items: Conversation[]; more: boolean }>('inbox', {
    filter: {
      limit,
      ...(status === '' ? {} : { status }),
      ...(owner === '' ? {} : { assignee: owner }),
      ...(channel === '' ? {} : { channel }),
      ...(search === '' ? {} : { search }),
    },
  });
  return (
    <>
      <Header title="Team inbox">
        <select
          aria-label="Show conversations"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setLimit(STEP);
          }}
        >
          <option value="open">Open</option>
          <option value="done">Done</option>
          <option value="">All</option>
        </select>
        <select
          aria-label="Written by"
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value);
            setLimit(STEP);
          }}
        >
          <option value="">Everywhere</option>
          <option value="email">Email</option>
          <option value="sms">Texts</option>
          <option value="whatsapp">WhatsApp</option>
          <option value="facebook">Facebook</option>
          <option value="instagram">Instagram</option>
          <option value="telegram">Telegram</option>
        </select>
        <OwnerFilter
          team={team}
          value={owner}
          onChange={(v) => {
            setOwner(v);
            setLimit(STEP);
          }}
        />
      </Header>
      <SupportTabs current="inbox" can={can} />
      <HeldMail can={can} />
      <HeldTexts can={can} changed={list.reload} />
      <form
        className="row mail-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(typed.trim());
          setLimit(STEP);
        }}
      >
        <input
          aria-label="Search the inbox"
          placeholder="Search by name, subject or words"
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            if (e.target.value === '') setSearch('');
          }}
        />
        <button type="submit">Search</button>
      </form>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="email" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>
          {search !== '' || owner !== '' || channel !== '' || status !== 'open' ? (
            'No conversations match.'
          ) : (
            <>
              Nothing is waiting for an answer. Email with your contacts shows up here once saving
              is turned on for a mailbox
              {can('updateMailbox') ? (
                <>
                  {' '}
                  in <a href="#/settings">Settings</a>
                </>
              ) : null}
              . So do texts, once Twilio is connected, and messages on{' '}
              <a href="#/social">Facebook, Instagram and Telegram</a>.
            </>
          )}
        </Empty>
      ) : (
        <>
          <ul className="list mail-list" aria-label="Conversations">
            {list.data.items.map((c) => (
              <li key={c.id} className={c.unread > 0 ? 'new' : undefined}>
                <a href={`#/inbox/${c.id}`}>
                  <span className="row between">
                    <strong>{c.contactName}</strong>
                    <span className="muted small">{when(c.lastMessageAt)}</span>
                  </span>
                  <span className="mail-subject">{c.subject}</span>
                  <span className="muted small mail-preview">{c.preview}</span>
                </a>
                <span className="row">
                  {c.unread > 0 ? <Badge tone="warn">{c.unread} new</Badge> : null}
                  {c.ticketId === null ? null : <Badge>Ticket</Badge>}
                  <span className="muted small">
                    {c.assigneeId === null ? 'Nobody yet' : ownerName(team, c.assigneeId)}
                    {c.mailboxName === null ? '' : ` · ${c.mailboxName}`}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {list.data.more ? (
            <button
              type="button"
              onClick={() => {
                setLimit(limit + STEP);
              }}
            >
              Show more
            </button>
          ) : null}
        </>
      )}
    </>
  );
}

/** Email the team sent in to be logged that SAM would not save by itself. */
function HeldMail({ can }: { can: Can }) {
  const held = useLoad<Held[]>(can('saveHeldMail') ? 'heldMail' : null);
  if (held.data === null || held.data.length === 0) return null;
  return (
    <Card title="Email to check before it is saved">
      <p className="muted">
        Someone sent these in to be logged. Check that they are real, and whose they are.
      </p>
      <ul className="list">
        {held.data.map((h) => (
          <HeldRow key={h.id} held={h} done={held.reload} />
        ))}
      </ul>
    </Card>
  );
}

function HeldRow({ held: h, done }: { held: Held; done: () => void }) {
  const [email, setEmail] = useState(h.contactAddress ?? '');
  return (
    <li>
      <p>
        <strong>{h.subject}</strong>{' '}
        <span className="muted small">
          sent in from {h.sender}, {when(h.sentAt)}
        </span>
      </p>
      <p className="muted small">
        {h.reason === 'not_checked'
          ? 'Your email provider did not confirm who sent it, so it could be a fake.'
          : 'This address is not one of your contacts yet. Saving adds it.'}
      </p>
      <details>
        <summary>Read it</summary>
        <p className="pre">{h.body === '' ? '(no text)' : h.body}</p>
      </details>
      <div className="row">
        <Field label={h.kind === 'in' ? 'Written by (customer)' : 'Sent to (customer)'}>
          <input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
        </Field>
        <ActionButton
          label="Save it"
          run={() => call('saveHeldMail', { id: h.id, email })}
          done={done}
        />
        <ActionButton
          label="Throw away"
          run={() => call('discardHeldMail', { id: h.id })}
          done={done}
        />
      </div>
    </li>
  );
}

export function MailPage({ id, can }: { id: string; can: Can }) {
  const team = useTeam();
  const data = useLoad<{
    conversation: Conversation;
    messages: Message[];
    replyTo: string | null;
    others: string[];
  }>('mailConversation', { id });
  const via = data.data?.conversation.channel;
  const isText = via === 'sms' || via === 'whatsapp';
  const texts = useLoad<TextDetails>(isText ? 'textDetails' : null, { id }, [data.data]);
  const action = useAction();
  const unread = (data.data?.conversation.unread ?? 0) > 0 && can('markMail');
  /** Opening it reads it, once: "mark as unread" must not undo itself. */
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!unread || opened) return;
    setOpened(true);
    void call('markMail', { id, read: true });
  }, [unread, opened, id]);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="conversation" />;
  const { conversation: c, messages, replyTo, others } = data.data;
  return (
    <>
      <Header title={c.subject}>
        <Badge tone={c.status === 'open' ? 'warn' : 'good'}>
          {c.status === 'open' ? 'Open' : 'Done'}
        </Badge>
        {can('setMailStatus') ? (
          <ActionButton
            label={c.status === 'open' ? 'Mark as done' : 'Open again'}
            run={() => call('setMailStatus', { id, status: c.status === 'open' ? 'done' : 'open' })}
            done={data.reload}
          />
        ) : null}
        {can('markMail') && c.status === 'open' ? (
          <ActionButton
            label="Mark as unread"
            run={() => call('markMail', { id, read: false })}
            done={() => {
              go('/inbox');
            }}
          />
        ) : null}
        {can('ticketFromMail') && c.ticketId === null ? (
          <ActionButton
            label="Make a ticket"
            run={async () => {
              const t = await call<{ id: string }>('ticketFromMail', { id, ticket: {} });
              go(`/tickets/${t.id}`);
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/inbox">← Team inbox</a>
        {' · '}
        {c.contactId === null ? (
          c.contactName
        ) : (
          <a href={`#/contacts/${c.contactId}`}>{c.contactName}</a>
        )}
        {c.mailboxName === null ? '' : ` · ${c.mailboxName}`}
      </p>
      <div className="mail-owner">
        <Field label="Who answers">
          <OwnerSelect
            team={team}
            label="Who answers"
            nobody="Nobody yet"
            value={c.assigneeId}
            disabled={!can('setMailOwner') || action.busy}
            onChange={(userId) => {
              void action.run(() => call('setMailOwner', { id, userId })).then(data.reload);
            }}
          />
        </Field>
      </div>
      <ErrorNote error={action.error} />
      <Card>
        <ol
          className="chat"
          aria-label={
            isText ? 'Texts and notes' : via === 'email' ? 'Emails and notes' : 'Messages and notes'
          }
        >
          {messages.map((m) => (
            <li key={m.id} className={m.kind}>
              <span className="muted small">
                {m.kind === 'note'
                  ? `Internal note${m.author === null ? '' : ` by ${m.author}`}`
                  : `${m.kind === 'out' && m.author !== null ? `${m.author}, ` : ''}${m.from}${
                      m.to.length === 0 ? '' : ` to ${m.to.join(', ')}`
                    }${m.cc.length === 0 ? '' : ` (copy to ${m.cc.join(', ')})`}`}
                {' · '}
                {when(m.createdAt)}
              </span>
              {isText && m.body === '' ? null : <MailText text={m.body} />}
              <TextPictures files={(texts.data?.files ?? []).filter((f) => f.messageId === m.id)} />
              {m.attachments.length === 0 ? null : (
                <p className="muted small">
                  Files (open them in your mailbox): {m.attachments.join(', ')}
                </p>
              )}
              {m.problem === null ? null : <p className="error">Not sent: {m.problem}</p>}
            </li>
          ))}
        </ol>
        {c.ticketId === null &&
        (c.channel === 'facebook' || c.channel === 'instagram' || c.channel === 'telegram') ? (
          <SocialAnswer id={id} name={replyTo} can={can} changed={data.data} reload={data.reload} />
        ) : c.ticketId === null && (c.channel === 'sms' || c.channel === 'whatsapp') ? (
          texts.data === null ? (
            <ErrorNote error={texts.error} />
          ) : (
            <TextAnswer
              id={id}
              via={c.channel}
              can={can}
              contactId={c.contactId}
              phone={replyTo}
              openUntil={texts.data.whatsappOpenUntil}
              reload={data.reload}
            />
          )
        ) : c.ticketId === null ? (
          <Answer
            id={id}
            can={can}
            contactId={c.contactId}
            replyTo={replyTo}
            others={others}
            reload={data.reload}
          />
        ) : (
          <p>
            This is a ticket now. <a href={`#/tickets/${c.ticketId}`}>Answer it there</a>.
          </p>
        )}
      </Card>
      {isText ? <TextAiCard id={id} can={can} changed={data.data} /> : null}
    </>
  );
}

/** What someone wrote, with the older email they quoted folded away. */
function MailText({ text }: { text: string }) {
  const lines = text.split('\n');
  const cut = lines.findIndex(
    (l, i) => i > 0 && (l.startsWith('>') || /^(On .+ wrote:|-+ ?Original Message ?-+)$/.test(l)),
  );
  if (cut === -1) return <p className="pre">{text === '' ? '(no text)' : text}</p>;
  return (
    <>
      <p className="pre">{lines.slice(0, cut).join('\n').trim()}</p>
      <details>
        <summary className="muted small">Earlier email</summary>
        <p className="pre muted">{lines.slice(cut).join('\n')}</p>
      </details>
    </>
  );
}

function Answer({
  id,
  can,
  contactId,
  replyTo,
  others,
  reload,
}: {
  id: string;
  can: Can;
  contactId: string | null;
  replyTo: string | null;
  others: string[];
  reload: () => void;
}) {
  const mayReply = can('replyToMail') && replyTo !== null;
  const [wanted, setKind] = useState<'reply' | 'note'>('reply');
  const kind = mayReply ? wanted : 'note';
  const [text, setText] = useState('');
  const [cc, setCc] = useState('');
  const { busy, error, run } = useAction();
  if (!mayReply && !can('addMailNote')) return null;
  const send = (done: boolean) => {
    const copies = cc.split(/[\s,;]+/).filter((x) => x !== '');
    void run(() =>
      kind === 'note'
        ? call('addMailNote', { id, text })
        : call('replyToMail', {
            id,
            reply: { body: text, done, ...(copies.length === 0 ? {} : { cc: copies }) },
          }),
    ).then((ok) => {
      if (ok) {
        setText('');
        setCc('');
      }
      reload();
    });
  };
  return (
    <form
      className="mail-answer"
      onSubmit={(e) => {
        e.preventDefault();
        send(false);
      }}
    >
      {mayReply && can('addMailNote') ? (
        <div className="row" role="radiogroup" aria-label="What to write">
          <label className="check">
            <input
              type="radio"
              name="kind"
              checked={kind === 'reply'}
              onChange={() => {
                setKind('reply');
              }}
            />
            Answer to {replyTo}
          </label>
          <label className="check">
            <input
              type="radio"
              name="kind"
              checked={kind === 'note'}
              onChange={() => {
                setKind('note');
              }}
            />
            Internal note
          </label>
        </div>
      ) : null}
      <textarea
        aria-label={kind === 'reply' ? 'Your answer' : 'Your note'}
        rows={5}
        placeholder={
          kind === 'reply'
            ? 'Write your answer. Your signature is added.'
            : 'Only your team sees this. Type @ and a name to tell someone.'
        }
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      {kind === 'reply' ? (
        <div className="row">
          <Field label="Copy to (optional)">
            <input
              value={cc}
              onChange={(e) => {
                setCc(e.target.value);
              }}
            />
          </Field>
          {others.length === 0 || cc !== '' ? null : (
            <button
              type="button"
              className="link"
              onClick={() => {
                setCc(others.join(', '));
              }}
            >
              Add everyone on the last email
            </button>
          )}
          <SnippetPicker
            can={can}
            contactId={contactId}
            onPick={(t) => {
              setText(text.trim() === '' ? t : `${text.trimEnd()}\n${t}`);
            }}
          />
          <AiDraftButton id={id} can={can} onDraft={setText} />
        </div>
      ) : null}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || text.trim() === ''}>
          {kind === 'note' ? 'Save note' : busy ? 'Sending…' : 'Send answer'}
        </button>
        {kind === 'reply' ? (
          <button
            type="button"
            disabled={busy || text.trim() === ''}
            onClick={() => {
              send(true);
            }}
          >
            Send and mark as done
          </button>
        ) : null}
      </div>
    </form>
  );
}
