import { useState } from 'react';
import {
  call,
  day,
  money,
  personName,
  when,
  type Contact,
  type Deal,
  type Invoice,
  type Page,
  type Task,
  type Ticket,
  downloadExport,
  saveFile,
} from '../api.js';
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
import { ActionButton, show } from '../kit.js';
import { OwnerFilter, OwnerSelect, ownerName, useTeam, type Team } from '../owners.js';
import { ContactEmails } from './Marketing.js';
import { PortalCard } from './Service.js';
import { ConsentCard, ContactTabs, EditContact } from './ContactTools.js';

export { STAGES, stageText } from '../stages.js';
import { STAGES, stageText } from '../stages.js';

import { ContactPlaybook } from './Playbooks.js';
import { DEAL_ROLES } from './Deals.js';

type Can = (op: string) => boolean;

export function Contacts({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState('');
  const [owner, setOwner] = useState('');
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const team = useTeam();
  const list = useLoad<Page<Contact>>('contacts', {
    limit: 100,
    ...(search.trim() === '' ? {} : { search: search.trim() }),
    ...(stage === '' ? {} : { lifecycleStage: stage }),
    ...(owner === '' ? {} : { ownerId: owner }),
  });
  return (
    <>
      <Header title="Contacts">
        {can('exportCsv') ? (
          <ActionButton label="Export" run={() => downloadExport('contacts')} />
        ) : null}
        <input
          type="search"
          aria-label="Search contacts"
          placeholder="Search name or email"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        <select
          aria-label="Stage"
          value={stage}
          onChange={(e) => {
            setStage(e.target.value);
          }}
        >
          <option value="">All stages</option>
          {STAGES.map((s) => (
            <option key={s} value={s}>
              {stageText(s)}
            </option>
          ))}
        </select>
        <OwnerFilter team={team} value={owner} onChange={setOwner} />
        {can('createContact') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New contact
          </button>
        ) : null}
      </Header>
      <ContactTabs current="contacts" can={can} />
      {adding ? (
        <NewContact
          onDone={(id) => {
            setAdding(false);
            if (id !== null) go(`/contacts/${id}`);
          }}
        />
      ) : null}
      <ErrorNote error={list.error} />
      {picked.length > 0 && can('bulkContacts') ? (
        <BulkBar
          ids={picked}
          team={team}
          done={() => {
            setPicked([]);
            list.reload();
          }}
        />
      ) : null}
      {list.data === null ? (
        list.error === null ? (
          <Loading what="contacts" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>No contacts match.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {can('bulkContacts') ? (
                <th>
                  <input
                    type="checkbox"
                    aria-label="Pick everyone shown"
                    checked={picked.length > 0 && picked.length === list.data.items.length}
                    onChange={(e) => {
                      setPicked(e.target.checked ? (list.data?.items ?? []).map((c) => c.id) : []);
                    }}
                  />
                </th>
              ) : null}
              <th>Name</th>
              <th>Email</th>
              <th>Stage</th>
              <th>Source</th>
              <th>Owner</th>
              <th>Added</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((c) => (
              <tr key={c.id}>
                {can('bulkContacts') ? (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Pick ${personName(c)}`}
                      checked={picked.includes(c.id)}
                      onChange={(e) => {
                        setPicked(
                          e.target.checked ? [...picked, c.id] : picked.filter((id) => id !== c.id),
                        );
                      }}
                    />
                  </td>
                ) : null}
                <td>
                  <a href={`#/contacts/${c.id}`}>{personName(c)}</a>
                </td>
                <td>{c.email ?? '—'}</td>
                <td>
                  <Badge>{stageText(c.lifecycleStage)}</Badge>
                </td>
                <td>{c.source ?? '—'}</td>
                <td>{ownerName(team, c.ownerId)}</td>
                <td>{day(c.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** Changes the picked contacts at once: owner, stage, an automation, or archive. */
function BulkBar({ ids, team, done }: { ids: string[]; team: Team; done: () => void }) {
  const workflows = useLoad<{ id: string; name: string }[]>('workflows', { status: 'active' });
  const [kind, setKind] = useState('owner');
  const [value, setValue] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const change =
    kind === 'owner'
      ? { kind, ownerId: value === '' ? null : value }
      : kind === 'stage'
        ? { kind, lifecycleStage: value === '' ? 'lead' : value }
        : kind === 'automation'
          ? { kind, workflowId: value }
          : { kind: 'archive', archived: true };
  return (
    <Card title={`${String(ids.length)} picked`}>
      <div className="row">
        <select
          aria-label="Change"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setValue('');
            setResult(null);
          }}
        >
          <option value="owner">Give them an owner</option>
          <option value="stage">Move them to a stage</option>
          <option value="automation">Start an automation for them</option>
          <option value="archive">Archive them</option>
        </select>
        {kind === 'owner' ? (
          <OwnerSelect
            team={team}
            value={value === '' ? null : value}
            label="New owner"
            onChange={(id) => {
              setValue(id ?? '');
            }}
          />
        ) : null}
        {kind === 'stage' ? (
          <select
            aria-label="New stage"
            value={value === '' ? 'lead' : value}
            onChange={(e) => {
              setValue(e.target.value);
            }}
          >
            {STAGES.map((st) => (
              <option key={st} value={st}>
                {stageText(st)}
              </option>
            ))}
          </select>
        ) : null}
        {kind === 'automation' ? (
          <select
            aria-label="Automation"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
            }}
          >
            <option value="">Choose one that is turned on</option>
            {(workflows.data ?? []).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          className="primary"
          disabled={busy || (kind === 'automation' && value === '')}
          onClick={() => {
            void run(async () => {
              const r = await call<{ changed: number; skipped: { reason: string }[] }>(
                'bulkContacts',
                { ids, change },
              );
              const why = [...new Set(r.skipped.map((x) => x.reason))].join('; ');
              setResult(
                `Changed ${String(r.changed)}.` +
                  (r.skipped.length === 0 ? '' : ` Skipped ${String(r.skipped.length)}: ${why}`),
              );
              if (r.skipped.length === 0) done();
            });
          }}
        >
          Apply
        </button>
      </div>
      <ErrorNote error={error} />
      {result === null ? null : <p role="status">{result}</p>}
    </Card>
  );
}

function NewContact({ onDone }: { onDone: (id: string | null) => void }) {
  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    lifecycleStage: 'lead',
  });
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => {
    setForm({ ...form, [k]: e.target.value });
  };
  return (
    <Card title="New contact">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          let id: string | null = null;
          void run(async () => {
            const contact = Object.fromEntries(
              Object.entries(form).filter(([, v]) => v.trim() !== ''),
            );
            id = (await call<Contact>('createContact', { contact })).id;
          }).then((ok) => {
            if (ok) onDone(id);
          });
        }}
      >
        <Field label="First name">
          <input value={form.firstName} onChange={set('firstName')} />
        </Field>
        <Field label="Last name">
          <input value={form.lastName} onChange={set('lastName')} />
        </Field>
        <Field label="Email">
          <input type="email" value={form.email} onChange={set('email')} />
        </Field>
        <Field label="Phone">
          <input value={form.phone} onChange={set('phone')} />
        </Field>
        <Field label="Stage">
          <select value={form.lifecycleStage} onChange={set('lifecycleStage')}>
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {stageText(s)}
              </option>
            ))}
          </select>
        </Field>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Add contact
          </button>
          <button
            type="button"
            onClick={() => {
              onDone(null);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

interface ContactCard {
  contact: Contact & { custom?: Record<string, unknown>; companyId?: string | null };
  company?: { id: string; name: string } | null;
  score: { score: number; breakdown: { reason?: string; points: number }[] };
  nextSteps: { action: string; why: string }[];
  notes: { id: string; body: string; createdAt: string }[];
  tasks: Task[];
  deals: (Deal & { role: string | null; main: boolean })[];
  tickets: Ticket[];
  invoices: Invoice[];
  records: { id: string; object: string; name: string }[];
}

interface SamEvent {
  id: string;
  type: string;
  occurredAt: string;
  source: string;
  properties: Record<string, unknown>;
}

export function ContactPage({ id, can }: { id: string; can: Can }) {
  const card = useLoad<ContactCard>('contact', { id });
  const timeline = useLoad<{ items: SamEvent[] }>('timeline', { id, options: { limit: 30 } });
  const [note, setNote] = useState('');
  const [task, setTask] = useState('');
  const [summary, setSummary] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const team = useTeam();
  const reload = () => {
    card.reload();
    timeline.reload();
  };
  if (card.error !== null) return <ErrorNote error={card.error} />;
  if (card.data === null) return <Loading what="contact" />;
  const { contact: c } = card.data;
  return (
    <>
      <Header title={personName(c)}>
        <Badge>{stageText(c.lifecycleStage)}</Badge>
        <Badge tone="good">score {card.data.score.score}</Badge>
        {can('updateContact') ? (
          <select
            aria-label="Change stage"
            value={c.lifecycleStage}
            onChange={(e) => {
              void action
                .run(() => call('updateContact', { id, patch: { lifecycleStage: e.target.value } }))
                .then(reload);
            }}
          >
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {stageText(s)}
              </option>
            ))}
          </select>
        ) : null}
        <OwnerSelect
          team={team}
          value={c.ownerId}
          disabled={!can('updateContact')}
          onChange={(ownerId) => {
            void action.run(() => call('updateContact', { id, patch: { ownerId } })).then(reload);
          }}
        />
        {can('summarizeContact') ? (
          <button
            type="button"
            disabled={action.busy}
            onClick={() => {
              void action.run(async () => {
                setSummary(await call<string>('summarizeContact', { id }));
              });
            }}
          >
            Summarise with AI
          </button>
        ) : null}
        {can('archiveContact') ? (
          <button
            type="button"
            className="danger"
            onClick={() => {
              void action
                .run(() => call('archiveContact', { id, archived: c.archivedAt === null }))
                .then(reload);
            }}
          >
            {c.archivedAt === null ? 'Archive' : 'Restore'}
          </button>
        ) : null}
      </Header>
      <ErrorNote error={action.error} />
      {summary === null ? null : (
        <Card title="AI summary">
          <p className="pre">{summary}</p>
        </Card>
      )}
      <div className="grid2">
        <Card title="Details">
          {editing ? (
            <EditContact
              contact={c}
              onDone={(saved) => {
                setEditing(false);
                if (saved) reload();
              }}
            />
          ) : null}
          <dl className="details" hidden={editing}>
            <dt>Email</dt>
            <dd>{c.email ?? '—'}</dd>
            <dt>Phone</dt>
            <dd>{c.phone ?? '—'}</dd>
            <dt>Source</dt>
            <dd>{c.source ?? '—'}</dd>
            <dt>Company</dt>
            <dd>
              {card.data.company === null || card.data.company === undefined ? (
                '—'
              ) : (
                <a href={`#/companies/${card.data.company.id}`}>{card.data.company.name}</a>
              )}
            </dd>
            {Object.entries(c.custom ?? {}).map(([k, v]) => (
              <span key={k} className="contents">
                <dt>{k.replaceAll('_', ' ')}</dt>
                <dd>{show(v)}</dd>
              </span>
            ))}
            <dt>Added</dt>
            <dd>{day(c.createdAt)}</dd>
          </dl>
          {can('updateContact') && !editing ? (
            <button
              type="button"
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit details
            </button>
          ) : null}
          {card.data.nextSteps.length > 0 ? (
            <>
              <h3>Suggested next steps</h3>
              <ul className="list">
                {card.data.nextSteps.map((s) => (
                  <li key={s.action}>
                    <strong>{s.action}</strong> <span className="muted">— {s.why}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </Card>
        <Card title="Notes">
          {can('addNote') ? (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void action
                  .run(() => call('addNote', { note: { contactId: id, body: note } }))
                  .then((ok) => {
                    if (ok) setNote('');
                    reload();
                  });
              }}
            >
              <input
                aria-label="New note"
                placeholder="Add a note (type @ and a name to tell a teammate)"
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                }}
              />
              <button type="submit" disabled={note.trim() === ''}>
                Add
              </button>
            </form>
          ) : null}
          {card.data.notes.length === 0 ? <Empty>No notes yet.</Empty> : null}
          <ul className="list">
            {card.data.notes.map((n) => (
              <li key={n.id}>
                <p className="pre">{n.body}</p>
                <span className="muted small">{when(n.createdAt)}</span>{' '}
                {can('deleteNote') ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Delete note ${n.body.slice(0, 30)}`}
                    onClick={() => {
                      void action.run(() => call('deleteNote', { id: n.id })).then(reload);
                    }}
                  >
                    Delete
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Tasks">
          {can('createTask') ? (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void action
                  .run(() => call('createTask', { task: { title: task, contactId: id } }))
                  .then((ok) => {
                    if (ok) setTask('');
                    reload();
                  });
              }}
            >
              <input
                aria-label="New task"
                placeholder="Add a task"
                value={task}
                onChange={(e) => {
                  setTask(e.target.value);
                }}
              />
              <button type="submit" disabled={task.trim() === ''}>
                Add
              </button>
            </form>
          ) : null}
          <ul className="list">
            {card.data.tasks.map((t) => (
              <li key={t.id}>
                <label className="row">
                  <input
                    type="checkbox"
                    checked={t.status === 'done'}
                    disabled={!can('setTaskDone')}
                    onChange={() => {
                      void call('setTaskDone', { id: t.id, done: t.status !== 'done' }).then(
                        reload,
                      );
                    }}
                  />
                  <span className={t.status === 'done' ? 'struck' : ''}>{t.title}</span>
                </label>
                {can('deleteTask') ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Delete task ${t.title}`}
                    onClick={() => {
                      void action.run(() => call('deleteTask', { id: t.id })).then(reload);
                    }}
                  >
                    Delete
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Deals, support and money">
          <ul className="list">
            {card.data.deals.map((d) => (
              <li key={d.id}>
                Deal: <a href="#/deals">{d.name}</a> {money(d.amountCents, d.currency)}{' '}
                {d.main ? <Badge>main contact</Badge> : null}
                {d.role === null ? null : <Badge>{DEAL_ROLES[d.role] ?? d.role}</Badge>}
              </li>
            ))}
            {card.data.tickets.map((t) => (
              <li key={t.id}>
                Ticket{' '}
                <a href={`#/tickets/${t.id}`}>
                  #{t.number} {t.subject}
                </a>{' '}
                <Badge>{t.status}</Badge>
              </li>
            ))}
            {card.data.invoices.map((i) => (
              <li key={i.id}>
                Invoice INV-{i.number} {money(i.totalCents, i.currency)}{' '}
                <Badge tone={i.overdue ? 'bad' : 'plain'}>{i.overdue ? 'overdue' : i.status}</Badge>
              </li>
            ))}
            {card.data.records.map((r) => (
              <li key={r.id}>
                {r.object}: <a href={`#/records/${r.object}`}>{r.name}</a>
              </li>
            ))}
          </ul>
          {card.data.deals.length +
            card.data.tickets.length +
            card.data.invoices.length +
            card.data.records.length ===
          0 ? (
            <Empty>Nothing yet.</Empty>
          ) : null}
        </Card>
      </div>
      <ConsentCard contactId={id} can={can} />
      <ContactEmails contactId={id} can={can} />
      <ContactRuns contactId={id} can={can} />
      {can('logActivity') ? <LogActivity contactId={id} saved={reload} /> : null}
      <ContactPlaybook contactId={id} can={can} saved={reload} />
      {can('portalLinks') ? <PortalCard contactId={id} can={can} /> : null}
      <Card title="Timeline">
        <ErrorNote error={timeline.error} />
        <ol className="timeline">
          {timeline.data?.items.map((e) => (
            <li key={e.id}>
              <span className="muted small">{when(e.occurredAt)}</span>{' '}
              {e.type.replaceAll('.', ' ').replaceAll('_', ' ')}
              {e.type === 'call.logged' || e.type === 'meeting.logged' ? (
                <span className="muted">
                  {' '}
                  · {typeof e.properties.outcome === 'string' ? e.properties.outcome : ''}
                  {typeof e.properties.by === 'string' ? ` by ${e.properties.by}` : ''}
                  {typeof e.properties.notes === 'string' ? `: ${e.properties.notes}` : ''}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </Card>
      {can('eraseContact') ? <PrivacyCard contactId={id} /> : null}
    </>
  );
}

/** Privacy requests (GDPR / CCPA): a copy of everything about the person, or erasing them. */
function PrivacyCard({ contactId }: { contactId: string }) {
  const [typed, setTyped] = useState('');
  const erase = useAction();
  return (
    <Card title="Privacy requests">
      <p className="muted">
        If this person asks what you hold about them, download it all as one file. If they ask to be
        forgotten, erase them: their details are removed for good, your sales and invoice totals
        stay, and SAM will never email them or import them again by accident.
      </p>
      <div className="row">
        <ActionButton
          label="Export data"
          run={async () => {
            const data = await call<unknown>('exportContactData', { id: contactId });
            saveFile(
              `contact-${contactId}.json`,
              JSON.stringify(data, null, 2),
              'application/json',
            );
          }}
        />
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void erase
            .run(() => call('eraseContact', { id: contactId, confirmation: typed }))
            .then((ok) => {
              if (ok) go('/contacts');
            });
        }}
      >
        <Field label="To erase, type their email address (or full name if they have no email)">
          <input
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
            }}
          />
        </Field>
        <button type="submit" className="danger" disabled={erase.busy || typed.trim() === ''}>
          Erase permanently
        </button>
      </form>
      <ErrorNote error={erase.error} />
    </Card>
  );
}

interface ContactRun {
  id: string;
  workflowId: string;
  workflowName: string;
  status: 'active' | 'completed' | 'exited' | 'failed';
  startedAt: string;
}

const RUN_WORDS: Record<ContactRun['status'], string> = {
  active: 'in it now',
  completed: 'finished',
  exited: 'stopped',
  failed: 'failed',
};

/** The automations and sequences this person is in, with a way to start or stop one. */
function ContactRuns({ contactId, can }: { contactId: string; can: (op: string) => boolean }) {
  const runs = useLoad<ContactRun[]>('contactRuns', { contactId });
  const flows = useLoad<{ id: string; name: string }[]>(can('enroll') ? 'workflows' : null, {
    status: 'active',
  });
  const [workflowId, setWorkflowId] = useState('');
  const action = useAction();
  const busy = new Set(
    (runs.data ?? []).filter((r) => r.status === 'active').map((r) => r.workflowId),
  );
  const startable = (flows.data ?? []).filter((f) => !busy.has(f.id));
  return (
    <Card title="Automations and sequences">
      {runs.data === null || runs.data.length === 0 ? (
        <Empty>Not in any automation yet.</Empty>
      ) : (
        <ul className="list">
          {runs.data.map((r) => (
            <li key={r.id} className="row between">
              <span>
                <a href={`#/automations/${r.workflowId}`}>{r.workflowName}</a>{' '}
                <Badge tone={r.status === 'failed' ? 'bad' : 'plain'}>{RUN_WORDS[r.status]}</Badge>{' '}
                <span className="muted">since {day(r.startedAt)}</span>
              </span>
              {r.status === 'active' && can('stopRun') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Take out of ${r.workflowName}`}
                  onClick={() => {
                    void action.run(() => call('stopRun', { id: r.id })).then(runs.reload);
                  }}
                >
                  Take out
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {startable.length === 0 ? null : (
        <div className="row">
          <select
            aria-label="Automation to start"
            value={workflowId}
            onChange={(e) => {
              setWorkflowId(e.target.value);
            }}
          >
            <option value="">Start in an automation…</option>
            {startable.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={workflowId === '' || action.busy}
            onClick={() => {
              void action
                .run(() => call('enroll', { workflowId, contactId }))
                .then(() => {
                  setWorkflowId('');
                  runs.reload();
                });
            }}
          >
            Start
          </button>
        </div>
      )}
      <ErrorNote error={action.error ?? runs.error} />
    </Card>
  );
}

const OUTCOMES = {
  call: ['connected', 'left voicemail', 'no answer', 'busy', 'wrong number'],
  meeting: ['completed', 'no show', 'rescheduled', 'cancelled'],
} as const;

/** Log a call or meeting that happened outside SAM, so it is on the timeline. */
function LogActivity({ contactId, saved }: { contactId: string; saved: () => void }) {
  const [kind, setKind] = useState<'call' | 'meeting'>('call');
  const [outcome, setOutcome] = useState('connected');
  const [notes, setNotes] = useState('');
  const [minutes, setMinutes] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const action = useAction();
  return (
    <Card title="Log a call or meeting">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void action
            .run(() =>
              call('logActivity', {
                log: {
                  contactId,
                  kind,
                  outcome,
                  ...(notes.trim() === '' ? {} : { notes: notes.trim() }),
                  ...(minutes === '' ? {} : { minutes: Number(minutes) }),
                },
              }),
            )
            .then((ok) => {
              if (!ok) return;
              setDone(`Logged the ${kind}.`);
              setNotes('');
              setMinutes('');
              saved();
            });
        }}
      >
        <select
          aria-label="What happened"
          value={kind}
          onChange={(e) => {
            const k = e.target.value as 'call' | 'meeting';
            setKind(k);
            setOutcome(OUTCOMES[k][0]);
          }}
        >
          <option value="call">Call</option>
          <option value="meeting">Meeting</option>
        </select>
        <select
          aria-label="Outcome"
          value={outcome}
          onChange={(e) => {
            setOutcome(e.target.value);
          }}
        >
          {OUTCOMES[kind].map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        <input
          aria-label="Minutes"
          type="number"
          min="0"
          placeholder="Minutes"
          value={minutes}
          onChange={(e) => {
            setMinutes(e.target.value);
          }}
        />
        <input
          aria-label="What was said"
          placeholder="What was said (optional)"
          value={notes}
          onChange={(e) => {
            setNotes(e.target.value);
          }}
        />
        <button type="submit" className="primary" disabled={action.busy}>
          Log it
        </button>
      </form>
      {done === null ? null : <p role="status">{done}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}
