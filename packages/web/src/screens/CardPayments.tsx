import { useState } from 'react';
import { call, day, money, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { say } from '../language.js';

interface Agreement {
  id: string;
  status: 'asked' | 'active' | 'stopped';
  consent: string;
  maxCents: number;
  currency: string;
  cardLabel: string | null;
  askedAt: string;
  agreedAt: string | null;
  stoppedAt: string | null;
  stoppedBy: string | null;
}
interface Charge {
  id: string;
  invoiceId: string;
  number: string | null;
  amountCents: number;
  status: 'sending' | 'paid' | 'failed';
  problem: string | null;
  createdAt: string;
}

const STOPPED: Record<string, string> = {
  customer: 'the customer stopped it',
  team: 'stopped here',
  'new card': 'a newer card took its place',
  'no answer': 'the customer did not use the link',
  finished: 'the repeat invoice ended',
};
const CHARGE: Record<Charge['status'], [string, 'good' | 'bad' | 'warn']> = {
  sending: ['waiting for Stripe', 'warn'],
  paid: ['paid', 'good'],
  failed: ['did not go through', 'bad'],
};

/** Paying one repeat invoice from the customer's saved card. */
export function CardPayments({
  repeat,
  can,
  onClose,
}: {
  repeat: { id: string; name: string; currency: string; amountCents: number; status: string };
  can: (op: string) => boolean;
  onClose: () => void;
}) {
  const load = useLoad<{ ready: boolean; agreements: Agreement[]; charges: Charge[] }>(
    'cardPayments',
    { recurringId: repeat.id },
  );
  const [max, setMax] = useState((repeat.amountCents / 100).toFixed(2));
  const { busy, error, run } = useAction();
  const active = load.data?.agreements.find((a) => a.status === 'active');
  const asked = load.data?.agreements.find((a) => a.status === 'asked');
  const over = load.data?.agreements.filter((a) => a.status === 'stopped') ?? [];
  const running = repeat.status === 'active' || repeat.status === 'paused';
  const lastTry = new Map<string, string>();
  for (const c of load.data?.charges ?? []) {
    if (!lastTry.has(c.invoiceId)) lastTry.set(c.invoiceId, c.id);
  }
  return (
    <Card title={`Card payments for “${repeat.name}”`}>
      <ErrorNote error={load.error} />
      {load.data === null ? (
        <Loading what="card payments" />
      ) : (
        <>
          {active === undefined ? (
            <p>
              {asked === undefined
                ? 'The customer pays each invoice themselves.'
                : `We emailed the customer a link to save a card on ${when(asked.askedAt)}. Until they do, they pay each invoice themselves.`}
            </p>
          ) : (
            <>
              <p>
                <Badge tone="good">On</Badge> Each invoice is paid from the customer’s{' '}
                {active.cardLabel} on the day it is due, up to{' '}
                {money(active.maxCents, active.currency)}.
              </p>
              <p className="muted">
                They agreed on {when(active.agreedAt)} to these words: {active.consent}
              </p>
            </>
          )}
          {(active ?? asked) !== undefined && can('stopCardPayments') ? (
            <ActionButton
              label={active === undefined ? 'Take the request back' : 'Stop card payments'}
              confirm={
                active === undefined
                  ? 'Take the request back? A card saved with that link will not be used.'
                  : 'Stop charging this card? The customer then pays each invoice themselves.'
              }
              run={() => call('stopCardPayments', { id: (active ?? asked)?.id })}
              done={load.reload}
            />
          ) : null}
          {!running || !can('askForCard') ? null : load.data.ready ? (
            <form
              className="form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() =>
                  call('askForCard', { ask: { recurringId: repeat.id, maxAmount: Number(max) } }),
                ).then((ok) => {
                  if (ok) load.reload();
                });
              }}
            >
              <Field label={`The most one invoice may take (${repeat.currency})`}>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  value={max}
                  onChange={(e) => {
                    setMax(e.target.value);
                  }}
                />
              </Field>
              <ErrorNote error={error} />
              <div className="row">
                <button type="submit" className="primary" disabled={busy}>
                  {active === undefined
                    ? asked === undefined
                      ? 'Ask to pay by card automatically'
                      : 'Send a new link'
                    : 'Ask for a new card'}
                </button>
              </div>
              <p className="muted wide">
                The customer gets an email with a page of Stripe, where they save the card and
                agree. SAM never sees the card number. Every invoice email has a link to stop. An
                invoice above the most is not charged: the customer gets a pay link instead.
              </p>
            </form>
          ) : (
            <p className="muted">
              To let customers pay automatically, connect Stripe and the newest version of your
              online relay in Settings. The relay holds the page where customers stop.
            </p>
          )}
          {load.data.charges.length === 0 ? null : (
            <table className="table">
              <caption className="muted">Payments from the card</caption>
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Amount</th>
                  <th>When</th>
                  <th>Result</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {load.data.charges.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <a href={`#/money/${c.invoiceId}`}>{c.number ?? 'Invoice'}</a>
                    </td>
                    <td>{money(c.amountCents, repeat.currency)}</td>
                    <td>{when(c.createdAt)}</td>
                    <td>
                      <Badge tone={CHARGE[c.status][1]}>{say(CHARGE[c.status][0])}</Badge>
                      {c.problem === null ? null : <span className="muted"> {c.problem}</span>}
                    </td>
                    <td>
                      {c.status === 'failed' &&
                      active !== undefined &&
                      lastTry.get(c.invoiceId) === c.id &&
                      can('retryCardCharge') ? (
                        <ActionButton
                          label="Try the card again"
                          confirm={`Charge ${money(c.amountCents, repeat.currency)} to the customer’s card again?`}
                          run={() => call('retryCardCharge', { invoiceId: c.invoiceId })}
                          done={load.reload}
                        />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {over.length === 0 ? null : (
            <details>
              <summary>Earlier agreements ({over.length})</summary>
              <ul>
                {over.map((a) => (
                  <li key={a.id}>
                    {a.cardLabel ?? 'No card saved'}, asked {day(a.askedAt)}, ended{' '}
                    {day(a.stoppedAt)}: {say(STOPPED[a.stoppedBy ?? ''] ?? 'ended')}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <button type="button" onClick={onClose}>
        Close
      </button>
    </Card>
  );
}
