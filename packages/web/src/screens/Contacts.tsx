import { CardScan } from './CardScan.js';
import { useState } from 'react';
import {
  call,
  day,
  money,
  personName,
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
import { say } from '../language.js';
import { ActionButton, SpecField, cleanValues, type FormValues } from '../kit.js';
import { OwnerFilter, OwnerSelect, ownerName, useTeam, type Team } from '../owners.js';
import { EmailAddressesCard } from './EmailExtras.js';
import { CallCard } from './CallCard.js';
import { ContactEmails } from './Marketing.js';
import { PreferenceLinkCard, SuggestedCard } from './EmailTools.js';
import { PortalCard } from './Service.js';
import {
  ConsentCard,
  ContactTabs,
  EditContact,
  isHandPicked,
  type Segment,
} from './ContactTools.js';

export { STAGES, stageText } from '../stages.js';
import { STAGES, stageText } from '../stages.js';
import { customSpecs, recordPatch, useNeededFields, type CustomField } from '../recordFields.js';

import { ContactPlaybook } from './Playbooks.js';
import { AiBadge, BulkLabels, LabelChips, LabelFilter, RecordLabels } from '../care.js';
import { DEAL_ROLES } from './Deals.js';
import { ContractsCard } from './Contracts.js';
import { WrittenContractsCard } from './WrittenContracts.js';
import { StatementCard } from './MoneyExtras.js';
import { HealthCard } from './Health.js';
import { ProjectsCard } from './Projects.js';
import { NearbyCard } from './CustomerMap.js';
import { PeopleLinksCard } from './PeopleLinks.js';
import { CallNotesCard } from './CallNotes.js';
import { CallerCheckCard } from './CallerCheck.js';
import { restoreLink } from './Restore.js';
import { LoggedFields } from './Work.js';
import { CustomerValueCard } from './WorkReports.js';
import {
  FilesCard,
  HistoryCard,
  NotesCard,
  OwnFields,
  TasksCard,
  TimelineCard,
  type SamEvent,
} from './RecordCards.js';
import { PrepaidCard } from './Prepaid.js';
import { PointsCard } from './Rewards.js';
import { ShopOrdersCard } from './Shops.js';
import { AgeCard } from './Texts.js';
import { OthersOn } from '../others.js';
import { WithdrawnNote } from './Withdrawals.js';

type Can = (op: string) => boolean;

export function Contacts({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState('');
  const [owner, setOwner] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const team = useTeam();
  const list = useLoad<Page<Contact>>('contacts', {
    limit: 100,
    ...(search.trim() === '' ? {} : { search: search.trim() }),
    ...(stage === '' ? {} : { lifecycleStage: stage }),
    ...(owner === '' ? {} : { ownerId: owner }),
    ...(label === '' ? {} : { label }),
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
        <LabelFilter type="contact" value={label} onChange={setLabel} version={list.data} />
        {can('createContact') && can('readCard') ? (
          <button
            type="button"
            onClick={() => {
              setScanning(true);
            }}
          >
            Scan a card
          </button>
        ) : null}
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
      {scanning ? (
        <CardScan
          can={can}
          onDone={(id) => {
            setScanning(false);
            if (id !== null) go(`/contacts/${id}`);
          }}
        />
      ) : null}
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
          canRestore={can('restoreRecords')}
          team={team}
          reload={list.reload}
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
                  <span className="row">
                    <a href={`#/contacts/${c.id}`}>{personName(c)}</a>
                    <AiBadge by={c.madeByAi} />
                    <LabelChips labels={c.labels} />
                  </span>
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

/** Changes the picked contacts at once: owner, labels, stage, an automation, or archive. */
function BulkBar({
  ids,
  canRestore,
  team,
  reload,
  done,
}: {
  ids: string[];
  canRestore: boolean;
  team: Team;
  /** After a change that leaves the same people picked. */
  reload: () => void;
  done: () => void;
}) {
  const workflows = useLoad<{ id: string; name: string }[]>('workflows', { status: 'active' });
  const lists = useLoad<Segment[]>('segments');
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
          : kind === 'list'
            ? { kind, segmentId: value }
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
          <option value="list">Add them to a list</option>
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
        {kind === 'list' ? (
          <select
            aria-label="Hand-picked list"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
            }}
          >
            <option value="">Choose a hand-picked list</option>
            {(lists.data ?? []).filter(isHandPicked).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          className="primary"
          disabled={busy || ((kind === 'automation' || kind === 'list') && value === '')}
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
        {canRestore ? (
          <a href={restoreLink('contact', ids)}>Bring them back to a past date</a>
        ) : null}
      </div>
      <BulkLabels type="contact" ids={ids} done={reload} />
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
  const needed = useNeededFields(form.lifecycleStage, Object.keys(form));
  const [more, setMore] = useState<FormValues>({});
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
            const contact = {
              ...Object.fromEntries(Object.entries(form).filter(([, v]) => v.trim() !== '')),
              ...recordPatch(needed, cleanValues(needed, more)),
            };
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
        {needed.map((s) => (
          <SpecField
            key={s.key}
            spec={s}
            value={more[s.key]}
            onChange={(v) => {
              setMore({ ...more, [s.key]: v });
            }}
          />
        ))}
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

export function ContactPage({ id, can }: { id: string; can: Can }) {
  const card = useLoad<ContactCard>('contact', { id });
  const timeline = useLoad<{ items: SamEvent[] }>('timeline', { id, options: { limit: 30 } });
  const lists = useLoad<{ id: string; name: string }[]>('contactLists', { contactId: id });
  const [summary, setSummary] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [filesAdded, setFilesAdded] = useState(0);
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
      <OthersOn kind="contact" id={id} writing={editing} />
      <Header title={personName(c)}>
        <AiBadge by={c.madeByAi} full />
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
      <RecordLabels type="contact" id={id} labels={c.labels} can={can} saved={reload} />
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
            <dt>Place</dt>
            <dd>{[c.postcode, c.region, c.country].filter((x) => x !== null).join(', ') || '—'}</dd>
            <OwnFields objectType="contact" custom={c.custom} />
            {(lists.data ?? []).length === 0 ? null : (
              <>
                <dt>Hand-picked lists</dt>
                <dd>
                  {(lists.data ?? []).map((l, i) => (
                    <span key={l.id}>
                      {i === 0 ? '' : ', '}
                      <a href={`#/lists/${l.id}`}>{l.name}</a>
                    </span>
                  ))}
                </dd>
              </>
            )}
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
        {can('callInfo') ? <CallCard contactId={id} can={can} onDone={reload} /> : null}
        <NotesCard link={{ contactId: id }} notes={card.data.notes} can={can} saved={reload} />
        <TasksCard link={{ contactId: id }} tasks={card.data.tasks} can={can} saved={reload} />
        <Card title="Deals, support and money">
          <ul className="list">
            {card.data.deals.map((d) => (
              <li key={d.id}>
                Deal: <a href={`#/deals/${d.id}`}>{d.name}</a> {money(d.amountCents, d.currency)}{' '}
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
                <Badge>{say(t.status)}</Badge>
              </li>
            ))}
            {card.data.invoices.map((i) => (
              <li key={i.id}>
                Invoice INV-{i.number} {money(i.totalCents, i.currency)}{' '}
                <Badge tone={i.overdue ? 'bad' : 'plain'}>
                  {say(i.overdue ? 'overdue' : i.status)}
                </Badge>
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
      <PeopleLinksCard key={id} contactId={id} name={personName(c)} can={can} />
      <NearbyCard key={`near ${id}`} type="contact" id={id} can={can} />
      <CallerCheckCard key={`caller ${id}`} contactId={id} can={can} />
      <HealthCard type="contact" id={id} can={can} />
      <CustomerValueCard type="contact" id={id} />
      <ShopOrdersCard key={`shop ${id}`} contactId={id} />
      <StatementCard of={{ contactId: id }} people={[c]} can={can} />
      <WithdrawnNote of={{ contactId: id }} can={can} />
      <ContractsCard link={{ contactId: id }} can={can} />
      <WrittenContractsCard key={`contracts ${id}`} link={{ contactId: id }} can={can} />
      <ProjectsCard link={{ contactId: id }} can={can} />
      <FilesCard key={filesAdded} recordType="contact" recordId={id} can={can} />
      <EmailAddressesCard contactId={id} version={c.updatedAt} can={can} onChange={reload} />
      <ConsentCard key={c.updatedAt} contactId={id} can={can} />
      {c.email === null ? null : <PreferenceLinkCard key={`link ${id}`} contactId={id} can={can} />}
      <AgeCard key={`age ${id}`} contactId={id} can={can} />
      <PointsCard key={`points ${id}`} contactId={id} can={can} />
      <PrepaidCard key={`prepaid ${id}`} contactId={id} can={can} />
      {can('suggestedProducts') ? <SuggestedCard contactId={id} /> : null}
      <ContactEmails
        contactId={id}
        can={can}
        onFile={() => {
          setFilesAdded((n) => n + 1);
        }}
      />
      <ContactRuns contactId={id} can={can} />
      {can('logActivity') ? <LogActivity contactId={id} saved={reload} /> : null}
      <CallNotesCard type="contact" id={id} can={can} changed={reload} />
      <ContactPlaybook contactId={id} can={can} saved={reload} />
      {can('portalLinks') ? <PortalCard contactId={id} can={can} /> : null}
      <TimelineCard items={timeline.data?.items ?? []} error={timeline.error} />
      {can('history') ? (
        <HistoryCard
          recordType="contact"
          recordId={id}
          version={c.updatedAt}
          can={can}
          undone={reload}
        />
      ) : null}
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
  const senders = useLoad<{ id: string; name: string; address: string }[]>(
    can('enroll') ? 'mailSenders' : null,
  );
  const [sendAs, setSendAs] = useState('');
  const [cc, setCc] = useState('');
  const sender = senders.data?.find((s) => s.id === sendAs);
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
                .run(() => {
                  const copies = cc.split(/[\s,;]+/).filter((x) => x !== '');
                  return call('enroll', {
                    workflowId,
                    contactId,
                    ...(sendAs === '' ? {} : { sendAs }),
                    ...(copies.length === 0 ? {} : { cc: copies }),
                  });
                })
                .then((ok) => {
                  if (ok) {
                    setWorkflowId('');
                    setSendAs('');
                    setCc('');
                  }
                  runs.reload();
                });
            }}
          >
            Start
          </button>
        </div>
      )}
      {workflowId === '' ? null : (
        <div className="form-grid">
          {senders.data === null || senders.data.length === 0 ? null : (
            <Field label="Its emails come from">
              <select
                value={sendAs}
                onChange={(e) => {
                  setSendAs(e.target.value);
                }}
              >
                <option value="">The business, as usual</option>
                {senders.data.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Copy each email to (optional)">
            <input
              value={cc}
              onChange={(e) => {
                setCc(e.target.value);
              }}
            />
          </Field>
          {sender === undefined ? null : (
            <p className="muted small">
              Signed by {sender.name} and sent from {sender.address}. Emails still go only to people
              who agreed to get them.
            </p>
          )}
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
  const fields = useLoad<CustomField[]>('customFields', { objectType: 'activity' });
  const specs = customSpecs(fields.data ?? []);
  const [own, setOwn] = useState<FormValues>({});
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
                  ...(specs.length === 0
                    ? {}
                    : { custom: recordPatch(specs, cleanValues(specs, own)).custom }),
                },
              }),
            )
            .then((ok) => {
              if (!ok) return;
              setDone(kind === 'call' ? 'Logged the call.' : 'Logged the meeting.');
              setNotes('');
              setMinutes('');
              setOwn({});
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
              {say(o)}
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
        <LoggedFields fields={specs} values={own} onChange={setOwn} />
        <button type="submit" className="primary" disabled={action.busy}>
          Log it
        </button>
      </form>
      {done === null ? null : <p role="status">{done}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}
