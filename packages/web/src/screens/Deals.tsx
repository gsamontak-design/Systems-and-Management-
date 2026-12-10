import { useState } from 'react';
import { call, day, downloadExport, money, type Deal, type Page, type Pipeline } from '../api.js';
import { ActionButton } from '../kit.js';
import { cheer } from '../mascot.js';
import { Badge, Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { OwnerFilter, OwnerSelect, ownerName, useTeam, type Team } from '../owners.js';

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
  const action = useAction();
  const movable = can('moveDeal');

  const stuckFor = (id: string) => stuck.data?.find((x) => x.dealId === id)?.days ?? null;
  if (pipelines.error !== null) return <ErrorNote error={pipelines.error} />;
  if (pipeline === undefined) return <Loading what="pipeline" />;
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
                void action
                  .run(() => call('moveDeal', { id, stageId: s.id }))
                  .then((ok) => {
                    if (ok && s.outcome === 'won') cheer();
                    deals.reload();
                  });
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
                        const to = pipeline.stages.find((st) => st.id === e.target.value);
                        void action
                          .run(() => call('moveDeal', { id: d.id, stageId: e.target.value }))
                          .then((ok) => {
                            if (ok && to?.outcome === 'won') cheer();
                            deals.reload();
                          });
                      }}
                    >
                      {pipeline.stages.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.name}
                        </option>
                      ))}
                    </select>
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
