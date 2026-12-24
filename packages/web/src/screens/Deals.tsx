import { useState } from 'react';
import {
  call,
  day,
  downloadExport,
  money,
  personName,
  type Contact,
  type Deal,
  type Invoice,
  type Page,
  type Pipeline,
  type Quote,
  type Task,
} from '../api.js';
import { DealPlanCard } from './DealPlan.js';
import { CallNotesCard } from './CallNotes.js';
import { RenewalCard } from './MoneyExtras.js';
import { WrittenContractsCard } from './WrittenContracts.js';
import { say } from '../language.js';
import { AiBadge, BulkLabels, LabelChips, LabelFilter, RecordLabels } from '../care.js';
import { ActionButton } from '../kit.js';
import { cheer } from '../axolotl.js';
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
import { OwnerFilter, OwnerSelect, ownerName, useTeam, type Team } from '../owners.js';
import { ContactPicker } from './Marketing.js';
import { DealCreditCard, DealFields, DealScoreCard } from './DealSales.js';
import { CurrencyInput } from '../currency.js';
import { DealViews, changeSettings, type DealSettings } from './DealViews.js';
import {
  FilesCard,
  HistoryCard,
  NotesCard,
  OwnFields,
  TasksCard,
  TimelineCard,
  type SamEvent,
} from './RecordCards.js';
import { TimeCard } from './Time.js';
import { ProjectsCard } from './Projects.js';
import { CompetitorInput, DealCompetitor, NoNextStepCard, useNoNextStep } from './WorkReports.js';
import { OthersOn } from '../others.js';

/** One board column's totals (core's StageSummary). */
interface StageSummary {
  stageId: string;
  home: { currency: string; amountCents: number; weightedCents: number; unconverted: number };
}

/** The part each person plays in a deal, in plain words. */
export const DEAL_ROLES: Record<string, string> = {
  decision_maker: 'Decision maker',
  champion: 'Champion (on our side)',
  influencer: 'Has a say',
  user: 'Will use it',
  billing: 'Pays the bills',
  other: 'Other',
};

/** The pipeline as a board: drag a deal to another column to move it. */
export function Deals({ can }: { can: (op: string) => boolean }) {
  const pipelines = useLoad<Pipeline[]>('pipelines');
  const [settings, setSettings] = useState<DealSettings>({});
  const pipeline = pipelines.data?.find((p) => p.id === settings.pipelineId) ?? pipelines.data?.[0];
  const { sort, ...filters } = { ...settings, pipelineId: pipeline?.id };
  const team = useTeam();
  const deals = useLoad<Page<Deal>>(pipeline === undefined ? null : 'deals', {
    ...filters,
    ...(sort === undefined ? {} : { sort }),
    limit: 500,
  });
  const stuck = useLoad<{ dealId: string; days: number }[]>('stuckDeals', {}, [deals.data]);
  const noStep = useNoNextStep(deals.data);
  // Column totals in the home currency, converted on the server with each deal's rate.
  const summary = useLoad<StageSummary[]>(
    pipeline === undefined ? null : 'pipelineSummary',
    filters,
    [deals.data],
  );
  const [adding, setAdding] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  const [losing, setLosing] = useState<{ deal: Deal; stageId: string } | null>(null);
  const [peopleOf, setPeopleOf] = useState<Deal | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const action = useAction();
  const movable = can('moveDeal');

  const stuckFor = (id: string) => stuck.data?.find((x) => x.dealId === id)?.days ?? null;
  if (pipelines.error !== null) return <ErrorNote error={pipelines.error} />;
  if (pipeline === undefined) return <Loading what="pipeline" />;
  /** A lost deal needs a reason, so moving into a lost stage asks for one first. */
  const move = (deal: Deal, stageId: string) => {
    if (pipeline.stages.find((st) => st.id === stageId)?.outcome === 'lost') {
      setLosing({ deal, stageId });
      return;
    }
    void action
      .run(() => call('moveDeal', { id: deal.id, stageId }))
      .then((ok) => {
        if (ok && pipeline.stages.find((st) => st.id === stageId)?.outcome === 'won') cheer();
        deals.reload();
      });
  };
  return (
    <>
      <Header title="Deals">
        {can('exportCsv') ? (
          <ActionButton label="Export" run={() => downloadExport('deals')} />
        ) : null}
        {can('renewals') ? <a href="#/renewals">Renewals</a> : null}
        {(pipelines.data?.length ?? 0) > 1 ? (
          <select
            aria-label="Pipeline"
            value={pipeline.id}
            onChange={(e) => {
              setSettings(changeSettings(settings, { pipelineId: e.target.value }));
            }}
          >
            {pipelines.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
        <OwnerFilter
          team={team}
          value={settings.ownerId ?? ''}
          onChange={(ownerId) => {
            setSettings(changeSettings(settings, { ownerId }));
          }}
        />
        <LabelFilter
          type="deal"
          value={settings.label ?? ''}
          version={deals.data}
          onChange={(label) => {
            setSettings(changeSettings(settings, { label }));
          }}
        />
        {can('createDeal') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New deal
          </button>
        ) : null}
      </Header>
      <DealViews settings={settings} onChange={setSettings} can={can} />
      <NoNextStepCard deals={noStep} />
      {adding ? (
        <NewDeal
          pipeline={pipeline}
          team={team}
          onDone={() => {
            setAdding(false);
            deals.reload();
          }}
        />
      ) : null}
      {losing === null ? null : (
        <LostReason
          deal={losing.deal}
          stageId={losing.stageId}
          onDone={() => {
            setLosing(null);
            deals.reload();
          }}
        />
      )}
      {peopleOf === null ? null : (
        <DealPeople
          deal={peopleOf}
          can={can}
          onClose={() => {
            setPeopleOf(null);
          }}
        />
      )}
      <ErrorNote error={action.error ?? deals.error} />
      {picked.length > 0 ? (
        <Card title={`${String(picked.length)} picked`}>
          <BulkLabels type="deal" ids={picked} done={deals.reload} />
        </Card>
      ) : null}
      <div className="board">
        {pipeline.stages.map((s) => {
          const here = deals.data?.items.filter((d) => d.stageId === s.id) ?? [];
          const home = summary.data?.find((x) => x.stageId === s.id)?.home;
          return (
            <section
              key={s.id}
              className={`column ${over === s.id ? 'over' : ''}`}
              aria-label={s.name}
              onDragOver={(e) => {
                if (!movable) return;
                e.preventDefault();
                setOver(s.id);
              }}
              onDragLeave={() => {
                setOver(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setOver(null);
                const id = e.dataTransfer.getData('text/deal');
                const deal = deals.data?.items.find((d) => d.id === id);
                if (deal === undefined || deal.stageId === s.id) return;
                move(deal, s.id);
              }}
            >
              <header>
                <h2>{s.name}</h2>
                <span className="muted small">
                  {here.length} ·{' '}
                  {home === undefined ? '…' : money(home.amountCents, home.currency)}
                  {home !== undefined && home.unconverted > 0
                    ? ` (+${String(home.unconverted)} without a rate)`
                    : ''}{' '}
                  · {Math.round(s.probability * 100)}%
                </span>
              </header>
              {here.map((d) => (
                <article
                  key={d.id}
                  className="deal"
                  draggable={movable}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/deal', d.id);
                  }}
                >
                  <span className="row">
                    {can('changeLabels') ? (
                      <input
                        type="checkbox"
                        aria-label={`Pick ${d.name}`}
                        checked={picked.includes(d.id)}
                        onChange={(e) => {
                          setPicked(
                            e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id),
                          );
                        }}
                      />
                    ) : null}
                    <a href={`#/deals/${d.id}`}>
                      <strong>{d.name}</strong>
                    </a>
                  </span>
                  {d.madeByAi == null && (d.labels ?? []).length === 0 ? null : (
                    <span className="row">
                      <AiBadge by={d.madeByAi} />
                      <LabelChips labels={d.labels} />
                    </span>
                  )}
                  <span>{money(d.amountCents, d.currency)}</span>
                  {stuckFor(d.id) === null ? null : (
                    <Badge tone="warn">stuck {String(stuckFor(d.id))} days</Badge>
                  )}
                  {noStep.some((x) => x.dealId === d.id) ? (
                    <Badge tone="warn">no next step</Badge>
                  ) : null}
                  {d.closeDate === null ? null : (
                    <span className="muted small">closes {day(d.closeDate)}</span>
                  )}
                  {d.reason === null || d.reason === undefined ? null : (
                    <span className="muted small">Why: {d.reason}</span>
                  )}
                  {can('updateDeal') ? (
                    <OwnerSelect
                      team={team}
                      label={`Owner of ${d.name}`}
                      value={d.ownerId}
                      onChange={(ownerId) => {
                        void action
                          .run(() => call('updateDeal', { id: d.id, patch: { ownerId } }))
                          .then(deals.reload);
                      }}
                    />
                  ) : (
                    <span className="muted small">{ownerName(team, d.ownerId)}</span>
                  )}
                  {movable ? (
                    <select
                      aria-label={`Move ${d.name}`}
                      className="small"
                      value={d.stageId}
                      onChange={(e) => {
                        move(d, e.target.value);
                      }}
                    >
                      {pipeline.stages.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  {can('dealContacts') ? (
                    <button
                      type="button"
                      className="small"
                      onClick={() => {
                        setPeopleOf(d);
                      }}
                    >
                      People
                    </button>
                  ) : null}
                </article>
              ))}
            </section>
          );
        })}
      </div>
    </>
  );
}

function NewDeal({
  pipeline,
  team,
  onDone,
}: {
  pipeline: Pipeline;
  team: Team;
  onDone: () => void;
}) {
  const [name, setName] = useState('');
  const [ownerId, setOwnerId] = useState<string | null>(team.meId);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [closeDate, setCloseDate] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title="New deal">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('createDeal', {
              deal: {
                name,
                pipelineId: pipeline.id,
                ...(amount === '' ? {} : { amount: Number(amount) }),
                ...(currency === '' ? {} : { currency }),
                ...(closeDate === '' ? {} : { closeDate }),
                ownerId,
              },
            }),
          ).then((ok) => {
            if (ok) onDone();
          });
        }}
      >
        <Field label="Name">
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            required
          />
        </Field>
        <Field label="Amount">
          <input
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
            }}
          />
        </Field>
        <Field label="Currency">
          <CurrencyInput value={currency} onChange={setCurrency} placeholder="Home currency" />
        </Field>
        <Field label="Expected close">
          <input
            type="date"
            value={closeDate}
            onChange={(e) => {
              setCloseDate(e.target.value);
            }}
          />
        </Field>
        <Field label="Owner">
          <OwnerSelect team={team} label="Deal owner" value={ownerId} onChange={setOwnerId} />
        </Field>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Add deal
          </button>
          <button type="button" onClick={onDone}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

/** Asks why a deal was lost: one of the usual reasons, or the team's own words. */
function LostReason({
  deal,
  stageId,
  onDone,
}: {
  deal: Deal;
  stageId: string;
  onDone: () => void;
}) {
  const reasons = useLoad<string[]>('lostReasons');
  const [pick, setPick] = useState('');
  const [own, setOwn] = useState('');
  const [competitor, setCompetitor] = useState(deal.competitor ?? '');
  const { busy, error, run } = useAction();
  const reason = pick === 'other' ? own.trim() : pick;
  return (
    <Card title={`Why was “${deal.name}” lost?`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('moveDeal', {
              id: deal.id,
              stageId,
              reason,
              ...(competitor.trim() === '' ? {} : { competitor: competitor.trim() }),
            }),
          ).then((ok) => {
            if (ok) onDone();
          });
        }}
      >
        <Field label="Reason">
          <select
            required
            value={pick}
            onChange={(e) => {
              setPick(e.target.value);
            }}
          >
            <option value="">Choose…</option>
            {reasons.data?.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
            <option value="other">Something else…</option>
          </select>
        </Field>
        {pick === 'other' ? (
          <Field label="In your own words">
            <input
              required
              maxLength={200}
              value={own}
              onChange={(e) => {
                setOwn(e.target.value);
              }}
            />
          </Field>
        ) : null}
        <CompetitorInput
          label="Who did they choose instead? (optional)"
          value={competitor}
          onChange={setCompetitor}
        />
        <ErrorNote error={error ?? reasons.error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy || reason === ''}>
            Mark as lost
          </button>
          <button type="button" onClick={onDone}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

interface DealPerson {
  contact: Contact;
  role: string | null;
  main: boolean;
}

/** Everyone on a deal and the part they play. */
function DealPeople({
  deal,
  can,
  onClose,
}: {
  deal: Deal;
  can: (op: string) => boolean;
  /** Left out on the deal's own page, where the card stays open. */
  onClose?: () => void;
}) {
  const people = useLoad<DealPerson[]>('dealContacts', { dealId: deal.id });
  const [contactId, setContactId] = useState('');
  const [role, setRole] = useState('decision_maker');
  const action = useAction();
  const change = (op: string, args: Record<string, unknown>) => {
    void action
      .run(() => call(op, { dealId: deal.id, ...args }))
      .then((ok) => {
        if (ok) {
          setContactId('');
          people.reload();
        }
      });
  };
  return (
    <Card
      title={`People on “${deal.name}”`}
      actions={
        onClose === undefined ? undefined : (
          <button type="button" onClick={onClose}>
            Close
          </button>
        )
      }
    >
      <ul className="plain">
        {people.data?.map((p) => (
          <li key={p.contact.id} className="row">
            <a href={`#/contacts/${p.contact.id}`}>{personName(p.contact)}</a>
            {p.main ? <Badge tone="good">Main contact</Badge> : null}
            {p.contact.archivedAt === null ? null : <Badge tone="warn">archived</Badge>}
            {can('setDealContactRole') ? (
              <select
                aria-label={`Role of ${personName(p.contact)}`}
                value={p.role ?? ''}
                onChange={(e) => {
                  change('setDealContactRole', { contactId: p.contact.id, role: e.target.value });
                }}
              >
                {p.role === null ? <option value="">No role yet</option> : null}
                {Object.entries(DEAL_ROLES).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="muted">{p.role === null ? '' : DEAL_ROLES[p.role]}</span>
            )}
            {can('removeDealContact') && !p.main ? (
              <button
                type="button"
                className="small"
                onClick={() => {
                  change('removeDealContact', { contactId: p.contact.id });
                }}
              >
                Take off deal
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {people.data?.length === 0 ? <p className="muted">Nobody on this deal yet.</p> : null}
      {can('addDealContact') ? (
        <div className="row">
          <ContactPicker label="Add a person" value={contactId} onChange={setContactId} />
          <select
            aria-label="Their role"
            value={role}
            onChange={(e) => {
              setRole(e.target.value);
            }}
          >
            {Object.entries(DEAL_ROLES).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={contactId === '' || action.busy}
            onClick={() => {
              change('addDealContact', { contactId, role });
            }}
          >
            Add to deal
          </button>
        </div>
      ) : null}
      <ErrorNote error={action.error ?? people.error} />
    </Card>
  );
}

interface DealPageData {
  /** The amount in the home currency, when the deal is in another one. */
  home: { currency: string; amountCents: number | null } | null;
  deal: Deal;
  pipeline: Pipeline;
  company: { id: string; name: string } | null;
  people: DealPerson[];
  notes: { id: string; body: string; createdAt: string }[];
  tasks: Task[];
  quotes: Quote[];
  invoices: Invoice[];
  timeline: { items: SamEvent[] };
}

/** One deal on its own page: details, stage, people, notes, tasks, money and what happened. */
export function DealPage({ id, can }: { id: string; can: (op: string) => boolean }) {
  const data = useLoad<DealPageData>('dealPage', { id });
  const noStep = useNoNextStep(data.data).some((x) => x.dealId === id);
  const [losing, setLosing] = useState<string | null>(null);
  const team = useTeam();
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="deal" />;
  const {
    deal: d,
    pipeline,
    company,
    people,
    notes,
    tasks,
    quotes,
    invoices,
    timeline,
  } = data.data;
  const stage = pipeline.stages.find((s) => s.id === d.stageId);
  const main = people.find((p) => p.main);
  const move = (stageId: string) => {
    if (pipeline.stages.find((st) => st.id === stageId)?.outcome === 'lost') {
      setLosing(stageId);
      return;
    }
    void action.run(() => call('moveDeal', { id, stageId })).then(data.reload);
  };
  return (
    <>
      <OthersOn kind="deal" id={id} writing={false} />
      <Header title={d.name}>
        <AiBadge by={d.madeByAi} full />
        <Badge>{stage?.name ?? 'stage'}</Badge>
        <Badge tone="good">{money(d.amountCents, d.currency)}</Badge>
        {noStep ? <Badge tone="warn">no next step</Badge> : null}
        {can('moveDeal') ? (
          <select
            aria-label="Change stage"
            value={d.stageId}
            onChange={(e) => {
              move(e.target.value);
            }}
          >
            {pipeline.stages.map((st) => (
              <option key={st.id} value={st.id}>
                {st.name}
              </option>
            ))}
          </select>
        ) : null}
        <OwnerSelect
          team={team}
          label="Deal owner"
          value={d.ownerId}
          disabled={!can('updateDeal')}
          onChange={(ownerId) => {
            void action.run(() => call('updateDeal', { id, patch: { ownerId } })).then(data.reload);
          }}
        />
      </Header>
      <ErrorNote error={action.error} />
      <p>
        <a href="#/deals">← All deals</a>
      </p>
      <RecordLabels type="deal" id={id} labels={d.labels} can={can} saved={data.reload} />
      {losing === null ? null : (
        <LostReason
          deal={d}
          stageId={losing}
          onDone={() => {
            setLosing(null);
            data.reload();
          }}
        />
      )}
      <div className="grid2">
        <Card title="Details">
          <dl className="details">
            <dt>Pipeline</dt>
            <dd>{pipeline.name}</dd>
            <dt>Stage</dt>
            <dd>
              {stage?.name ?? '—'} ({Math.round((stage?.probability ?? 0) * 100)}% likely)
            </dd>
            <dt>Amount</dt>
            <dd>
              {money(d.amountCents, d.currency)}
              {data.data.home === null ? null : (
                <span className="muted">
                  {' '}
                  {data.data.home.amountCents === null
                    ? `(no ${d.currency} exchange rate yet)`
                    : `≈ ${money(data.data.home.amountCents, data.data.home.currency)}`}
                </span>
              )}
            </dd>
            <dt>Expected close</dt>
            <dd>{day(d.closeDate)}</dd>
            {d.reason === null || d.reason === undefined ? null : (
              <>
                <dt>Why</dt>
                <dd>{d.reason}</dd>
              </>
            )}
            <dt>Main contact</dt>
            <dd>
              {main === undefined ? (
                '—'
              ) : (
                <a href={`#/contacts/${main.contact.id}`}>{personName(main.contact)}</a>
              )}
            </dd>
            <dt>Company</dt>
            <dd>
              {company === null ? '—' : <a href={`#/companies/${company.id}`}>{company.name}</a>}
            </dd>
            <dt>Owner</dt>
            <dd>{ownerName(team, d.ownerId)}</dd>
            {d.competitor == null || can('updateDeal') ? null : (
              <>
                <dt>Competitor</dt>
                <dd>{d.competitor}</dd>
              </>
            )}
            <OwnFields objectType="deal" custom={d.custom} />
          </dl>
          {can('updateDeal') ? (
            <DealCompetitor key={d.competitor} deal={d} done={data.reload} />
          ) : null}
          {can('updateDeal') ? <DealFields deal={d} done={data.reload} /> : null}
        </Card>
        {can('dealScore') ? <DealScoreCard key={d.updatedAt} id={id} /> : null}
        {can('dealSplit') ? <DealCreditCard key={d.ownerId} deal={d} can={can} /> : null}
        <RenewalCard key={`renew ${d.updatedAt}`} of={{ dealId: id }} can={can} />
        <WrittenContractsCard
          key={`contracts ${id}`}
          link={{ dealId: id, ...(d.contactId === null ? {} : { contactId: d.contactId }) }}
          can={can}
        />
        {can('dealPlan') ? (
          <DealPlanCard dealId={id} hasContact={d.contactId !== null} can={can} />
        ) : null}
        <DealPeople deal={d} can={can} />
        <NotesCard link={{ dealId: id }} notes={notes} can={can} saved={data.reload} />
        <TasksCard link={{ dealId: id }} tasks={tasks} can={can} saved={data.reload} />
        <Card title="Quotes and invoices">
          {quotes.length + invoices.length === 0 ? <Empty>None for this deal yet.</Empty> : null}
          <ul className="list">
            {quotes.map((q) => (
              <li key={q.id}>
                Quote <a href={`#/quotes/${q.id}`}>{q.title}</a> {money(q.totalCents, q.currency)}{' '}
                <Badge>{say(q.status)}</Badge>
              </li>
            ))}
            {invoices.map((i) => (
              <li key={i.id}>
                Invoice <a href={`#/money/${i.id}`}>INV-{i.number}</a>{' '}
                {money(i.totalCents, i.currency)}{' '}
                <Badge tone={i.overdue ? 'bad' : 'plain'}>
                  {say(i.overdue ? 'overdue' : i.status)}
                </Badge>
              </li>
            ))}
          </ul>
        </Card>
        <ProjectsCard link={{ dealId: id }} can={can} startable={stage?.outcome === 'won'} />
        <FilesCard recordType="deal" recordId={id} can={can} />
        <TimeCard dealId={id} can={can} />
      </div>
      <CallNotesCard type="deal" id={id} can={can} changed={data.reload} />
      <TimelineCard items={timeline.items} error={null} />
      {can('history') ? (
        <HistoryCard
          recordType="deal"
          recordId={id}
          version={d.updatedAt}
          can={can}
          undone={data.reload}
        />
      ) : null}
    </>
  );
}
