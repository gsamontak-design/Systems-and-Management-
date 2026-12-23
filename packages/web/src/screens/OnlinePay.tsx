import { useState } from 'react';
import { call, money, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Target = { formId: string } | { pageId: string } | { gatheringId: string };
interface View {
  price: { cents: number; currency: string } | null;
  currency: string;
  open: boolean;
  stripe: boolean;
  relay: boolean;
  payments: {
    id: string;
    contactId: string;
    name: string;
    cents: number;
    currency: string;
    status: 'waiting' | 'paid' | 'released' | 'dropped';
    invoiceId: string | null;
    createdAt: string;
    paidAt: string | null;
  }[];
}

const STATUS: Record<View['payments'][number]['status'], [string, string]> = {
  waiting: ['not paid yet', 'warn'],
  paid: ['paid', 'good'],
  released: ['not paid, time given back', 'bad'],
  dropped: ['cancelled', 'plain'],
};
const WORDS = {
  formId: {
    title: 'Payment',
    none: 'This form is free to answer.',
    how: 'After sending the form, people get a button to pay by card.',
  },
  gatheringId: {
    title: 'Price',
    none: 'This event is free.',
    how: 'People who sign up with the form get a button to pay by card. Those on the waiting list are asked when they get a place.',
  },
  pageId: {
    title: 'Deposit',
    none: 'People book without paying.',
    how: 'After picking a time, people pay by card. The time is kept for 60 minutes, and the invitation goes out once they paid. Bookings you make here never ask for it.',
  },
};

/** What a form, an event or a booking page costs, and who paid. */
export function OnlinePayCard({ target, can }: { target: Target; can: (op: string) => boolean }) {
  const words = WORDS[Object.keys(target)[0] as keyof typeof WORDS];
  const load = useLoad<View>('onlinePay', { target });
  const [typed, setTyped] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const v = load.data;
  if (v === null) {
    return (
      <Card title={words.title}>
        <ErrorNote error={load.error} />
        {load.error === null ? <Loading what="payments" /> : null}
      </Card>
    );
  }
  const price = typed ?? (v.price === null ? '' : (v.price.cents / 100).toFixed(2));
  const save = (amount: number | null) =>
    run(() => call('setOnlinePrice', { target, price: amount })).then((ok) => {
      // The price is kept even when Stripe could not make its page yet.
      if (ok) setTyped(null);
      load.reload();
    });
  return (
    <Card title={words.title}>
      <p>
        {v.price === null ? words.none : `${money(v.price.cents, v.price.currency)}. ${words.how}`}
      </p>
      {v.price === null || (v.open && v.relay) ? null : (
        <p role="status">
          <Badge tone="warn">not asked yet</Badge>{' '}
          {!v.stripe
            ? 'Connect Stripe in Settings first.'
            : !v.relay
              ? 'Your online relay is not connected, or is an older version that cannot ask for payments. Update it, and people are asked by themselves.'
              : 'Stripe has no page for this price yet. SAM tries again every 10 minutes.'}
        </p>
      )}
      {can('setOnlinePrice') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void save(Number(price));
          }}
        >
          <Field label={`Amount (${v.currency})`}>
            <input
              type="number"
              min="0.01"
              step="0.01"
              required
              value={price}
              onChange={(e) => {
                setTyped(e.target.value);
              }}
            />
          </Field>
          <button type="submit" disabled={busy}>
            Save amount
          </button>
          {v.price === null ? null : (
            <button type="button" disabled={busy} onClick={() => void save(null)}>
              Ask for nothing
            </button>
          )}
        </form>
      ) : null}
      <ErrorNote error={error} />
      <p className="muted small">
        Money goes straight to your Stripe account. SAM makes a paid invoice for it, without a
        separate line for tax.
      </p>
      {v.payments.length === 0 ? null : (
        <table className="table">
          <thead>
            <tr>
              <th>Who</th>
              <th>Amount</th>
              <th>Payment</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {v.payments.map((p) => (
              <tr key={p.id}>
                <td>
                  <a href={`#/contacts/${p.contactId}`}>{p.name}</a>
                </td>
                <td>{money(p.cents, p.currency)}</td>
                <td>
                  <Badge tone={STATUS[p.status][1]}>{STATUS[p.status][0]}</Badge>{' '}
                  <span className="muted">{when(p.paidAt ?? p.createdAt)}</span>
                </td>
                <td>
                  {p.invoiceId === null ? null : <a href={`#/money/${p.invoiceId}`}>Invoice</a>}
                  {p.status === 'waiting' && can('sendPayRequest') ? (
                    <ActionButton
                      label="Email the pay link"
                      run={() => call('sendPayRequest', { id: p.id })}
                      done={load.reload}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
