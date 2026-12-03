import { useState } from 'react';
import { call, day, money, type Invoice, type Quote } from '../api.js';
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

export function Money({ can }: { can: (op: string) => boolean }) {
  const [status, setStatus] = useState('');
  const invoices = useLoad<Invoice[]>(
    'invoices',
    status === 'overdue' ? { overdue: true } : status === '' ? {} : { status },
  );
  const owed =
    useLoad<{ currency: string; openCents: number; overdueCents: number }[]>('receivables');
  const quotes = useLoad<Quote[]>('quotes');
  const [paying, setPaying] = useState<Invoice | null>(null);
  return (
    <>
      <Header title="Money">
        <select
          aria-label="Invoices to show"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="">All invoices</option>
          <option value="open">Unpaid</option>
          <option value="overdue">Overdue</option>
          <option value="paid">Paid</option>
          <option value="draft">Drafts</option>
          <option value="void">Void</option>
        </select>
      </Header>
      <div className="kpis">
        {owed.data?.map((r) => (
          <div className="kpi" key={r.currency}>
            <span className="kpi-label">Owed to you ({r.currency})</span>
            <strong className="kpi-value">{money(r.openCents, r.currency)}</strong>
            {r.overdueCents > 0 ? (
              <span className="down">{money(r.overdueCents, r.currency)} overdue</span>
            ) : null}
          </div>
        ))}
      </div>
      {paying === null ? null : (
        <RecordPayment
          invoice={paying}
          onDone={() => {
            setPaying(null);
            invoices.reload();
            owed.reload();
          }}
        />
      )}
      <Card title="Invoices">
        <ErrorNote error={invoices.error} />
        {invoices.data === null ? (
          invoices.error === null ? (
            <Loading what="invoices" />
          ) : null
        ) : invoices.data.length === 0 ? (
          <Empty>No invoices here.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Customer</th>
                <th>Total</th>
                <th>Still owed</th>
                <th>Due</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {invoices.data.map((i) => (
                <tr key={i.id}>
                  <td>INV-{i.number}</td>
                  <td>
                    {i.contactId === null ? '—' : <a href={`#/contacts/${i.contactId}`}>view</a>}
                  </td>
                  <td>{money(i.totalCents, i.currency)}</td>
                  <td>{money(i.balanceCents, i.currency)}</td>
                  <td>{day(i.dueDate)}</td>
                  <td>
                    <Badge tone={i.overdue ? 'bad' : i.status === 'paid' ? 'good' : 'plain'}>
                      {i.overdue ? 'overdue' : i.status}
                    </Badge>
                  </td>
                  <td>
                    {i.status === 'open' && can('recordPayment') ? (
                      <button
                        type="button"
                        className="small"
                        onClick={() => {
                          setPaying(i);
                        }}
                      >
                        Record payment
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Quotes">
        {quotes.data?.length === 0 ? <Empty>No quotes yet.</Empty> : null}
        <ul className="list">
          {quotes.data?.map((q) => (
            <li key={q.id} className="row between">
              <span>
                Q-{q.number} {q.title}
              </span>
              <span className="row">
                {money(q.totalCents, q.currency)}{' '}
                <Badge
                  tone={
                    q.status === 'accepted' ? 'good' : q.status === 'declined' ? 'bad' : 'plain'
                  }
                >
                  {q.status}
                </Badge>
              </span>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

function RecordPayment({ invoice, onDone }: { invoice: Invoice; onDone: () => void }) {
  const [amount, setAmount] = useState((invoice.balanceCents / 100).toFixed(2));
  const [method, setMethod] = useState('bank_transfer');
  const [reference, setReference] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title={`Payment for INV-${String(invoice.number)}`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('recordPayment', {
              id: invoice.id,
              payment: {
                amount: Number(amount),
                method,
                ...(reference === '' ? {} : { reference }),
              },
            }),
          ).then((ok) => {
            if (ok) onDone();
          });
        }}
      >
        <Field label={`Amount (${invoice.currency})`}>
          <input
            type="number"
            min="0.01"
            step="0.01"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
            }}
            required
          />
        </Field>
        <Field label="How they paid">
          <select
            value={method}
            onChange={(e) => {
              setMethod(e.target.value);
            }}
          >
            <option value="bank_transfer">Bank transfer</option>
            <option value="card">Card</option>
            <option value="cash">Cash</option>
            <option value="stripe">Stripe</option>
            <option value="other">Other</option>
          </select>
        </Field>
        <Field label="Reference (optional)">
          <input
            value={reference}
            onChange={(e) => {
              setReference(e.target.value);
            }}
          />
        </Field>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save payment
          </button>
          <button type="button" onClick={onDone}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}
