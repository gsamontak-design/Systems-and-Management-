import { useState } from 'react';
import { call, day, ownMoney, type ServiceContract } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

interface Pause {
  id: string;
  from: string;
  until: string;
  movedEnd: number;
  toldAt: string | null;
}

/** Pausing one contract from a day to a day. */
export function PauseCard({
  contract: c,
  can,
  changed,
}: {
  contract: ServiceContract;
  can: (op: string) => boolean;
  changed: () => void;
}) {
  const list = useLoad<Pause[]>(can('contractPauses') ? 'contractPauses' : null, {
    contractId: c.id,
  });
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [moveEnd, setMoveEnd] = useState(c.endsOn !== null);
  const [tell, setTell] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const reload = (text: string) => {
    setNote(text);
    list.reload();
    changed();
  };
  if (list.data === null) return null;
  const today = new Date().toLocaleDateString('sv');
  return (
    <Card title="Pause this contract">
      <p>
        On paused days nothing counts against the contract, and it covers nothing: work you do then
        can be billed.{' '}
        {c.recurringInvoiceName === null
          ? ''
          : `The repeat invoice “${c.recurringInvoiceName}” keeps running. Change it yourself if the customer should not pay for these days.`}
      </p>
      {list.data.length === 0 ? null : (
        <ul className="plain">
          {list.data.map((p) => (
            <li key={p.id}>
              {day(p.from)} to {day(p.until)}
              {p.movedEnd === 0 ? '' : `, end moved by ${String(p.movedEnd)} days`}
              {p.toldAt === null ? '' : `, customer told ${day(p.toldAt)}`}{' '}
              {p.until >= today && can('endContractPause') ? (
                <ActionButton
                  label="End this pause"
                  confirm="End the pause now? If it moved the end of the contract, the end moves back with it. The customer is not told."
                  run={() => call('endContractPause', { id: p.id })}
                  done={() => {
                    reload('The pause has ended.');
                  }}
                />
              ) : null}
              {p.toldAt === null && c.contactId !== null && can('tellContractPause') ? (
                <ActionButton
                  label="Tell the customer"
                  confirm={`Email ${c.contactName ?? 'the customer'} about this pause?`}
                  run={() => call('tellContractPause', { id: p.id })}
                  done={() => {
                    reload('The customer was told by email.');
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {!can('pauseContract') || c.status === 'ended' ? null : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const p = await call<Pause>('pauseContract', {
                contractId: c.id,
                pause: { from, until, moveEnd },
              });
              // The pause is made, whatever happens to the email.
              reload('The contract is paused on these days.');
              if (!tell) return;
              await call('tellContractPause', { id: p.id });
              reload('The contract is paused on these days, and the customer was told by email.');
            });
          }}
        >
          <Field label="First paused day">
            <input
              type="date"
              required
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
              }}
            />
          </Field>
          <Field label="Last paused day">
            <input
              type="date"
              required
              min={from}
              value={until}
              onChange={(e) => {
                setUntil(e.target.value);
              }}
            />
          </Field>
          {c.endsOn === null ? null : (
            <label>
              <input
                type="checkbox"
                checked={moveEnd}
                onChange={(e) => {
                  setMoveEnd(e.target.checked);
                }}
              />{' '}
              Move the end of the contract by as many days
            </label>
          )}
          {c.contactId === null || !can('tellContractPause') ? null : (
            <label>
              <input
                type="checkbox"
                checked={tell}
                onChange={(e) => {
                  setTell(e.target.checked);
                }}
              />{' '}
              Tell {c.contactName ?? 'the customer'} by email
            </label>
          )}
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Pause
            </button>
          </div>
        </form>
      )}
      {note === null ? null : (
        <p className="good" role="status">
          {note}
        </p>
      )}
    </Card>
  );
}

interface Tally {
  count: number;
  cents: number;
}
interface Month {
  month: string;
  currency: string;
  signed: Tally;
  renewed: Tally;
  paused: Tally;
  lost: Tally;
  running: Tally;
}

/** What service contracts bring in, month by month. */
export function ContractIncome() {
  const r = useLoad<{ rows: Month[]; noValue: number }>('contractIncome');
  const cell = (t: Tally, currency: string) =>
    t.count === 0 ? '—' : `${String(t.count)} (${ownMoney(t.cents, currency)})`;
  return (
    <Card title="What contracts bring in">
      <ErrorNote error={r.error} />
      {r.data === null ? (
        <Loading what="the report" />
      ) : (
        <>
          <p className="muted">
            The last 12 months: how many, and what they bring in each month. This uses today’s price
            of each contract, for earlier months too. A new contract counts on its first day, a
            renewed one when it got a later end or a contract right after it, and a lost one on the
            day after its last.
          </p>
          {r.data.noValue === 0 ? null : (
            <p>
              {r.data.noValue === 1
                ? '1 contract is not in this report, because SAM doesn’t know what it brings in.'
                : `${String(r.data.noValue)} contracts are not in this report, because SAM doesn’t know what they bring in.`}{' '}
              Edit it and choose its repeat invoice or fill in the amount for each month.
            </p>
          )}
          {r.data.rows.length === 0 ? (
            <Empty>No contract with an amount yet.</Empty>
          ) : (
            <div className="table-scroll">
              <table className="table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>New</th>
                    <th>Renewed</th>
                    <th>Paused</th>
                    <th>Lost</th>
                    <th>Running, each month</th>
                  </tr>
                </thead>
                <tbody>
                  {r.data.rows.map((m) => (
                    <tr key={m.month + m.currency}>
                      <td>
                        {m.month.slice(5)}/{m.month.slice(0, 4)}
                      </td>
                      <td>{cell(m.signed, m.currency)}</td>
                      <td>{cell(m.renewed, m.currency)}</td>
                      <td>{cell(m.paused, m.currency)}</td>
                      <td>{cell(m.lost, m.currency)}</td>
                      <td>
                        <strong>{cell(m.running, m.currency)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
