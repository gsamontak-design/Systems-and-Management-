import { useState } from 'react';
import { SupportTabs } from './Service.js';
import { SnippetPicker } from './Snippets.js';
import { FilesCard } from './RecordCards.js';
import { AssetPicker } from './Equipment.js';
import { CoverageNote } from './Contracts.js';
import { TicketChanges } from './Changes.js';
import { TimeCard } from './Time.js';
import { OthersHere, TicketDetails } from './TicketExtras.js';
import {
  TICKET_STATUS,
  TicketViews,
  useTicketQuery,
  type TicketSettings,
  type TicketType,
} from './TicketViews.js';
import { ChecklistCard, LinkedCard } from './TicketCards.js';
import {
  ArticleFromTicket,
  MoodBadge,
  MoodNote,
  TicketAiCard,
  type TicketHint,
} from './TicketAi.js';
import { MajorCard, MajorProblems, type MajorProblem } from './MajorProblem.js';
import { CallerCheckCard } from './CallerCheck.js';
import { VisitsCard } from './Visits.js';
import {
  call,
  when,
  type ChangeRequest,
  type Coverage,
  type Page,
  type Ticket,
  type TicketMessage,
  type TicketStep,
  type TicketTemplate,
} from '../api.js';
import { AiBadge } from '../care.js';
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
import { Proof } from '../proof.js';
import { say } from '../language.js';

const OPEN = ['new', 'open', 'pending'];
const tone = (status: string) =>
  status === 'new' ? 'warn' : status === 'solved' || status === 'closed' ? 'good' : 'plain';

export function Tickets({ can }: { can: (op: string) => boolean }) {
  const [settings, setSettings] = useState<TicketSettings>({});
  const { show, ...filters } = settings;
  const query = useTicketQuery(settings);
  const list = useLoad<Page<Ticket>>(query === null ? null : 'tickets', query ?? {});
  const hints = useLoad<Record<string, TicketHint>>(can('ticketHints') ? 'ticketHints' : null, {
    ids: (list.data?.items ?? []).map((t) => t.id),
  });
  const types = useLoad<TicketType[]>('ticketTypes');
  const [typeId, setTypeId] = useState('');
  const [subject, setSubject] = useState('');
  const [email, setEmail] = useState('');
  const templates = useLoad<TicketTemplate[]>(can('ticketFromTemplate') ? 'ticketTemplates' : null);
  const [templateId, setTemplateId] = useState('');
  const action = useAction();
  return (
    <>
      <Header title="Support">
        <select
          aria-label="Show"
          value={show ?? ''}
          onChange={(e) => {
            setSettings(e.target.value === '' ? filters : { ...filters, show: e.target.value });
          }}
        >
          <option value="">Waiting on us</option>
          <option value="all">All tickets</option>
          {Object.entries(TICKET_STATUS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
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
                call(templateId === '' ? 'createTicket' : 'ticketFromTemplate', {
                  ...(templateId === '' ? {} : { templateId }),
                  ticket: {
                    subject,
                    channel: 'manual',
                    ...(email === '' ? {} : { email }),
                    ...(typeId === '' ? {} : { typeId }),
                  },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setSubject('');
                  setEmail('');
                  setTemplateId('');
                  setTypeId('');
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
          {templates.data === null || templates.data.length === 0 ? null : (
            <select
              aria-label="Start from a template"
              value={templateId}
              onChange={(e) => {
                const t = templates.data?.find((x) => x.id === e.target.value);
                setTemplateId(e.target.value);
                if (t !== undefined) setSubject(t.subject);
              }}
            >
              <option value="">No template</option>
              {templates.data.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
          {types.data === null || types.data.length === 0 ? null : (
            <select
              aria-label="Kind of ticket"
              value={typeId}
              onChange={(e) => {
                setTypeId(e.target.value);
              }}
            >
              <option value="">No kind</option>
              {types.data.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
          <button type="submit" className="primary" disabled={subject.trim() === ''}>
            Open ticket
          </button>
        </form>
      ) : null}
      <MajorProblems can={can} />
      <TicketViews settings={settings} onChange={setSettings} types={types.data ?? []} can={can} />
      <ErrorNote error={action.error ?? list.error ?? types.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="tickets" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>
          {Object.keys(settings).length === 0
            ? 'No tickets waiting. Well done!'
            : 'No tickets like this.'}
        </Empty>
      ) : (
        <div className="sideways">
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
                    <span className="row">
                      <a href={`#/tickets/${t.id}`}>{t.subject}</a>
                      <AiBadge by={t.madeByAi} />
                      <MoodBadge hint={hints.data?.[t.id]} />
                    </span>
                  </td>
                  <td>
                    <Badge tone={tone(t.status)}>{say(t.status)}</Badge>
                  </td>
                  <td>{say(t.priority)}</td>
                  <td>{say(t.channel)}</td>
                  <td>{when(t.resolutionDueAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <TicketAiCard
        can={can}
        changed={() => {
          list.reload();
          hints.reload();
        }}
      />
    </>
  );
}

export function TicketPage({ id, can }: { id: string; can: (op: string) => boolean }) {
  const data = useLoad<{
    ticket: Ticket;
    messages: TicketMessage[];
    steps: TicketStep[];
    linked: Ticket[];
    problem: Ticket | null;
    coverage: Coverage;
    changes: ChangeRequest[];
    major: MajorProblem | null;
    hint: TicketHint | null;
  }>('ticket', { id });
  const [body, setBody] = useState('');
  const [draftFiles, setDraftFiles] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [internal, setInternal] = useState(false);
  const [status, setStatus] = useState('pending');
  const [sent, setSent] = useState<string | null>(null);
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="ticket" />;
  const { ticket: t, messages, steps, linked, problem } = data.data;
  const answer = (anyway: boolean) => {
    void action
      .run(async () => {
        const r = await call<{ sentBy: string | null }>('replyToTicket', {
          id,
          reply: { body, internal, status, seen: messages.at(-1)?.id ?? null, anyway },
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
  };
  return (
    <>
      <Header title={`#${String(t.number)} ${t.subject}`}>
        <AiBadge by={t.madeByAi} full />
        <Badge tone={tone(t.status)}>{say(t.status)}</Badge>
        <Badge>{say(t.priority)}</Badge>
        {t.assignee === null ? null : <Badge>{t.assignee}</Badge>}
        {t.contactId === null ? null : <a href={`#/contacts/${t.contactId}`}>Customer</a>}
        {t.mergedInto === null ? null : (
          <a href={`#/tickets/${t.mergedInto}`}>Merged into another ticket</a>
        )}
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
              <option key={p} value={p}>
                {say(p)}
              </option>
            ))}
          </select>
        ) : null}
        {can('assets') ? <AssetPicker ticket={t} can={can} done={data.reload} /> : null}
      </Header>
      <CoverageNote coverage={data.data.coverage} />
      {can('mergeTickets') && t.mergedInto === null ? <MergeTicket key={t.id} ticket={t} /> : null}
      <MoodNote id={id} hint={data.data.hint} can={can} saved={data.reload} />
      <OthersHere
        ticketId={id}
        writing={body.trim() !== ''}
        last={messages.at(-1)?.id ?? null}
        reload={data.reload}
      />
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
              answer(false);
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
                      const r = await call<{ draft: string; files: string[] }>('draftTicketReply', {
                        id,
                      });
                      setBody(r.draft);
                      setDraftFiles(r.files);
                      setDraft(r.draft);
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
            {draft === '' || body === '' ? null : (
              <Proof text={draft} contactId={data.data.ticket.contactId} />
            )}
            {draftFiles.length === 0 || body === '' ? null : (
              <p className="muted small">The draft used your files: {draftFiles.join(', ')}</p>
            )}
            {sent === null ? null : <p className="muted">{sent}</p>}
            <ErrorNote error={action.error} />
            {action.error?.includes('or send anyway') === true ? (
              <button
                type="button"
                disabled={action.busy}
                onClick={() => {
                  answer(true);
                }}
              >
                Send anyway
              </button>
            ) : null}
          </form>
        </Card>
      ) : null}
      <ArticleFromTicket key={`article-${t.id}`} ticket={t} can={can} />
      <MajorCard
        key={`major-${t.id}`}
        ticket={t}
        major={data.data.major}
        can={can}
        saved={data.reload}
      />
      <LinkedCard
        key={`links-${t.id}`}
        ticket={t}
        linked={linked}
        problem={problem}
        can={can}
        saved={data.reload}
      />
      <ChecklistCard
        key={`steps-${t.id}`}
        ticketId={id}
        steps={steps}
        can={can}
        saved={data.reload}
      />
      <TicketChanges changes={data.data.changes} />
      <TicketDetails key={`fields-${t.id}`} ticket={t} can={can} saved={data.reload} />
      {t.contactId === null ? null : (
        <CallerCheckCard key={`caller-${t.id}`} contactId={t.contactId} ticketId={t.id} can={can} />
      )}
      <VisitsCard key={`visits-${t.id}`} ticket={t} can={can} />
      <TimeCard ticketId={id} can={can} />
      <FilesCard recordType="ticket" recordId={id} can={can} />
    </>
  );
}

/** "Merge into…": this ticket is a duplicate of another one, which carries on. */
function MergeTicket({ ticket }: { ticket: Ticket }) {
  const [open, setOpen] = useState(false);
  const [into, setInto] = useState('');
  const action = useAction();
  const others = useLoad<Page<Ticket>>(open ? 'tickets' : null, { status: OPEN, limit: 200 });
  const choices = (others.data?.items ?? [])
    .filter((o) => o.id !== ticket.id)
    .sort(
      (a, b) => Number(b.contactId === ticket.contactId) - Number(a.contactId === ticket.contactId),
    );
  const merge = (force: boolean) => {
    void action
      .run(() => call('mergeTickets', { primaryId: into, duplicateId: ticket.id, force }))
      .then((ok) => {
        if (ok) go(`/tickets/${into}`);
      });
  };
  if (!open) {
    return (
      <div className="row">
        <button
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          Merge into…
        </button>
      </div>
    );
  }
  return (
    <div className="row">
      <select
        aria-label="Merge into ticket"
        value={into}
        onChange={(e) => {
          setInto(e.target.value);
        }}
      >
        <option value="">Choose the ticket to keep</option>
        {choices.map((o) => (
          <option key={o.id} value={o.id}>
            #{o.number} {o.subject}
            {o.contactId === ticket.contactId ? '' : ' (another customer)'}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="primary"
        disabled={into === '' || action.busy}
        onClick={() => {
          merge(false);
        }}
      >
        Merge
      </button>
      {action.error?.includes('different customers') === true ? (
        <button
          type="button"
          disabled={action.busy}
          onClick={() => {
            merge(true);
          }}
        >
          Merge anyway
        </button>
      ) : null}
      <ErrorNote error={action.error ?? others.error} />
    </div>
  );
}
