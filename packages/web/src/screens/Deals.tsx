import { useState } from 'react';
import {
  call,
  day,
  downloadExport,
  money,
  personName,
  type Contact,
  type Deal,
  type Page,
  type Pipeline,
} from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { OwnerFilter, OwnerSelect, ownerName, useTeam, type Team } from '../owners.js';
import { ContactPicker } from './Marketing.js';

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
  const [pipelineId, setPipelineId] = useState<string | null>(null);
  const pipeline = pipelines.data?.find((p) => p.id === pipelineId) ?? pipelines.data?.[0];
  const [owner, setOwner] = useState('');
  const team = useTeam();
  const deals = useLoad<Page<Deal>>(pipeline === undefined ? null : 'deals', {
    pipelineId: pipeline?.id,
    limit: 500,
    ...(owner === '' ? {} : { ownerId: owner }),
  });
  const stuck = useLoad<{ dealId: string; days: number }[]>('stuckDeals', {}, [deals.data]);
  const [adding, setAdding] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  const [losing, setLosing] = useState<{ deal: Deal; stageId: string } | null>(null);
  const [peopleOf, setPeopleOf] = useState<Deal | null>(null);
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
    void action.run(() => call('moveDeal', { id: deal.id, stageId })).then(deals.reload);
  };
  return (
    <>
      <Header title="Deals">
        {can('exportCsv') ? (
          <ActionButton label="Export" run={() => downloadExport('deals')} />
        ) : null}
        {(pipelines.data?.length ?? 0) > 1 ? (
          <select
            aria-label="Pipeline"
            value={pipeline.id}
            onChange={(e) => {
              setPipelineId(e.target.value);
            }}
          >
            {pipelines.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
        <OwnerFilter team={team} value={owner} onChange={setOwner} />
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
      <div className="board">
        {pipeline.stages.map((s) => {
          const here = deals.data?.items.filter((d) => d.stageId === s.id) ?? [];
          const total = here.reduce((sum, d) => sum + (d.amountCents ?? 0), 0);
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
                  {here.length} · {money(total, here[0]?.currency ?? 'USD')} · {s.probability}%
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
                  <strong>{d.name}</strong>
                  <span>{money(d.amountCents, d.currency)}</span>
                  {stuckFor(d.id) === null ? null : (
                    <Badge tone="warn">stuck {String(stuckFor(d.id))} days</Badge>
                  )}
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
  const { busy, error, run } = useAction();
  const reason = pick === 'other' ? own.trim() : pick;
  return (
    <Card title={`Why was “${deal.name}” lost?`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => call('moveDeal', { id: deal.id, stageId, reason })).then((ok) => {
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
  onClose: () => void;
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
        <button type="button" onClick={onClose}>
          Close
        </button>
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
