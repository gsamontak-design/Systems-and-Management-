import { useState } from 'react';
import { SupportTabs } from './Service.js';
import { SnippetPicker } from './Snippets.js';
import { FilesCard } from './RecordCards.js';
import { call, when, type Page, type Ticket, type TicketMessage } from '../api.js';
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

const OPEN = ['new', 'open', 'pending'];
const tone = (status: string) =>
  status === 'new' ? 'warn' : status === 'solved' || status === 'closed' ? 'good' : 'plain';

export function Tickets({ can }: { can: (op: string) => boolean }) {
  const [show, setShow] = useState<'open' | 'all'>('open');
  const list = useLoad<Page<Ticket>>('tickets', {
    limit: 200,
    ...(show === 'open' ? { status: OPEN } : {}),
  });
  const [subject, setSubject] = useState('');
  const [email, setEmail] = useState('');
  const action = useAction();
  return (
    <>
      <Header title="Support">
        <select
          aria-label="Show"
          value={show}
          onChange={(e) => {
            setShow(e.target.value as 'open' | 'all');
          }}
        >
          <option value="open">Waiting on us</option>
          <option value="all">All tickets</option>
        </select>
      </Header>
      <SupportTabs current="tickets" can={can} />
      {can('createTicket') ? (
        <form
          className="row add-row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('createTicket', {
                  ticket: { subject, channel: 'manual', ...(email === '' ? {} : { email }) },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setSubject('');
                  setEmail('');
                }
                list.reload();
              });
          }}
        >
          <input
            aria-label="New ticket subject"
            placeholder="New ticket: what is it about?"
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
            }}
          />
          <input
            type="email"
            aria-label="Customer email"
            placeholder="Customer email (optional)"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
          <button type="submit" className="primary" disabled={subject.trim() === ''}>
            Open ticket
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? list.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="tickets" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>No tickets waiting. Well done!</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>Subject</th>
              <th>Status</th>
              <th>Priority</th>
              <th>From</th>
              <th>Due</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((t) => (
              <tr key={t.id}>
                <td>{t.number}</td>
                <td>
                  <a href={`#/tickets/${t.id}`}>{t.subject}</a>
                </td>
                <td>
                  <Badge tone={tone(t.status)}>{t.status}</Badge>
                </td>
                <td>{t.priority}</td>
                <td>{t.channel}</td>
                <td>{when(t.resolutionDueAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function TicketPage({ id, can }: { id: string; can: (op: string) => boolean }) {
  const data = useLoad<{ ticket: Ticket; messages: TicketMessage[] }>('ticket', { id });
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const [status, setStatus] = useState('pending');
  const [sent, setSent] = useState<string | null>(null);
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="ticket" />;
  const { ticket: t, messages } = data.data;
  return (
    <>
      <Header title={`#${String(t.number)} ${t.subject}`}>
        <Badge tone={tone(t.status)}>{t.status}</Badge>
        <Badge>{t.priority}</Badge>
        {t.contactId === null ? null : <a href={`#/contacts/${t.contactId}`}>Customer</a>}
        {can('updateTicket') ? (
          <select
            aria-label="Priority"
            value={t.priority}
            onChange={(e) => {
              void action
                .run(() => call('updateTicket', { id, patch: { priority: e.target.value } }))
                .then(data.reload);
            }}
          >
            {['low', 'normal', 'high', 'urgent'].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        ) : null}
      </Header>
      <div className="thread">
        {messages.length === 0 ? <Empty>No messages yet.</Empty> : null}
        {messages.map((m) => (
          <div
            key={m.id}
            className={`bubble ${m.kind === 'customer' ? 'user' : m.kind === 'note' ? 'note' : 'assistant'}`}
          >
            <span className="muted small">
              {m.kind === 'note'
                ? 'Internal note'
                : (m.author ?? (m.kind === 'customer' ? 'Customer' : 'Team'))}{' '}
              · {when(m.createdAt)}
            </span>
            <p className="pre">{m.body}</p>
          </div>
        ))}
      </div>
      {can('replyToTicket') ? (
        <Card title="Answer">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(async () => {
                  const r = await call<{ sentBy: string | null }>('replyToTicket', {
                    id,
                    reply: { body, internal, status },
                  });
                  setSent(
                    internal
                      ? 'Note saved.'
                      : r.sentBy === null
                        ? 'Saved (no way to reach the customer is set up).'
                        : `Sent by ${r.sentBy}.`,
                  );
                  setBody('');
                })
                .then(data.reload);
            }}
          >
            <textarea
              aria-label="Answer"
              rows={5}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
              }}
            />
            <div className="row">
              <label className="row">
                <input
                  type="checkbox"
                  checked={internal}
                  onChange={(e) => {
                    setInternal(e.target.checked);
                  }}
                />{' '}
                Internal note
              </label>
              <Field label="Then mark as">
                <select
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value);
                  }}
                >
                  <option value="open">open</option>
                  <option value="pending">waiting on customer</option>
                  <option value="solved">solved</option>
                </select>
              </Field>
              <SnippetPicker
                can={can}
                contactId={data.data.ticket.contactId}
                onPick={(t) => {
                  setBody(body.trim() === '' ? t : `${body.trimEnd()}\n\n${t}`);
                }}
              />
              {can('draftTicketReply') ? (
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => {
                    void action.run(async () => {
                      setBody((await call<{ draft: string }>('draftTicketReply', { id })).draft);
                    });
                  }}
                >
                  Draft with AI
                </button>
              ) : null}
              <button
                type="submit"
                className="primary"
                disabled={body.trim() === '' || action.busy}
              >
                {internal ? 'Save note' : 'Send answer'}
              </button>
            </div>
            {sent === null ? null : <p className="muted">{sent}</p>}
            <ErrorNote error={action.error} />
          </form>
        </Card>
      ) : null}
      <FilesCard recordType="ticket" recordId={id} can={can} />
    </>
  );
}
