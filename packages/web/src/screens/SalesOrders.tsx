import { useState } from 'react';
import { call, day, money, ownMoney, type Invoice, type SalesOrder } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, go, useLoad } from '../ui.js';
import { MoneyTabs } from './Money.js';
import { StagesCard } from './MoneyExtras.js';

type Can = (op: string) => boolean;

const WORDS = {
  open: 'open',
  part_delivered: 'part delivered',
  delivered: 'delivered',
  cancelled: 'cancelled',
} as const;
const tone = (s: SalesOrder['status']) =>
  s === 'delivered' ? 'good' : s === 'cancelled' ? 'bad' : 'plain';

export function SalesOrders({ can }: { can: Can }) {
  const orders = useLoad<SalesOrder[]>('salesOrders');
  const [status, setStatus] = useState('');
  const shown = orders.data?.filter((o) => status === '' || o.status === status);
  return (
    <>
      <Header title="Sales orders">
        <select
          aria-label="Orders to show"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="">All orders</option>
          {Object.entries(WORDS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </Header>
      <MoneyTabs current="sales-orders" can={can} />
      <ErrorNote error={orders.error} />
      {shown === undefined ? (
        <Loading what="orders" />
      ) : shown.length === 0 ? (
        <Empty>No orders here. Open an accepted quote and choose “Make order”.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Order</th>
              <th>Customer</th>
              <th>Total</th>
              <th>Made</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((o) => (
              <tr key={o.id}>
                <td>
                  <a href={`#/sales-orders/${o.id}`}>SO-{o.number}</a>
                </td>
                <td>
                  {o.contactId === null ? '—' : <a href={`#/contacts/${o.contactId}`}>view</a>}
                </td>
                <td>{money(o.totalCents, o.currency)}</td>
                <td>{day(o.createdAt)}</td>
                <td>
                  <Badge tone={tone(o.status)}>{WORDS[o.status]}</Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function SalesOrderPage({ id, can }: { id: string; can: Can }) {
  const one = useLoad<SalesOrder>('salesOrder', { id });
  const [delivered, setDelivered] = useState<Record<string, string>>({});
  const [toInvoice, setToInvoice] = useState<Record<string, string>>({});
  if (one.error !== null) return <ErrorNote error={one.error} />;
  if (one.data === null) return <Loading what="order" />;
  const o = one.data;
  const active = o.status !== 'cancelled';
  // Quantities have at most 3 decimal places.
  const left = (l: SalesOrder['lines'][number]) =>
    Math.round((l.quantity - l.invoiced) * 1000) / 1000;
  const picked = (values: Record<string, string>) =>
    Object.entries(values)
      .filter(([, v]) => v !== '')
      .map(([lineId, v]) => ({ lineId, quantity: Number(v) }));
  const box = (
    label: string,
    max: number,
    value: string,
    set: (v: string) => void,
    disabled: boolean,
  ) => (
    <input
      aria-label={label}
      type="number"
      min="0"
      max={max}
      step="any"
      disabled={disabled}
      value={value}
      onChange={(e) => {
        set(e.target.value);
      }}
    />
  );
  return (
    <>
      <Header title={`SO-${String(o.number)}`}>
        <Badge tone={tone(o.status)}>{WORDS[o.status]}</Badge>
      </Header>
      <MoneyTabs current="sales-orders" can={can} />
      <p>
        <a href="#/sales-orders">← All orders</a>
        {' · '}
        <a href={`#/quotes/${o.quoteId}`}>From quote</a>
        {o.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${o.contactId}`}>Customer</a>
          </>
        )}
      </p>
      <Card title="What was ordered">
        <table className="table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Ordered</th>
              <th>Price each</th>
              <th>Delivered so far</th>
              <th>Invoiced</th>
              <th>Invoice now</th>
            </tr>
          </thead>
          <tbody>
            {o.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.name}</td>
                <td>{l.quantity}</td>
                <td>{ownMoney(l.unitPriceCents, o.currency)}</td>
                <td>
                  {box(
                    `${l.name} delivered so far`,
                    l.quantity,
                    delivered[l.id] ?? String(l.delivered),
                    (v) => {
                      setDelivered({ ...delivered, [l.id]: v });
                    },
                    !active || !can('setDelivered'),
                  )}
                </td>
                <td>{l.invoiced}</td>
                <td>
                  {box(
                    `${l.name} to invoice now`,
                    left(l),
                    toInvoice[l.id] ?? String(left(l)),
                    (v) => {
                      setToInvoice({ ...toInvoice, [l.id]: v });
                    },
                    !active || left(l) === 0 || !can('invoiceOrder'),
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <strong>Total {ownMoney(o.totalCents, o.currency)}</strong>
        </p>
        {o.notes === null ? null : <p className="muted">{o.notes}</p>}
        <div className="row">
          {active && picked(delivered).length > 0 ? (
            <ActionButton
              label="Save deliveries"
              primary
              run={() => call('setDelivered', { id, lines: picked(delivered) })}
              done={() => {
                setDelivered({});
                one.reload();
              }}
            />
          ) : null}
          {active && can('invoiceOrder') && o.lines.some((l) => left(l) > 0) ? (
            <ActionButton
              label="Make invoice"
              run={async () => {
                const inv = await call<Invoice>('invoiceOrder', {
                  id,
                  lines: o.lines.map((l) => ({
                    lineId: l.id,
                    quantity: Number(toInvoice[l.id] ?? left(l)),
                  })),
                });
                go(`/money/${inv.id}`);
              }}
            />
          ) : null}
          {(o.status === 'open' || o.status === 'part_delivered') && can('cancelSalesOrder') ? (
            <ActionButton
              label="Cancel order"
              confirm={`Cancel SO-${String(o.number)}? This can't be undone. Invoices already made stay as they are.`}
              run={() => call('cancelSalesOrder', { id })}
              done={one.reload}
            />
          ) : null}
        </div>
      </Card>
      {can('paymentStages') && o.status !== 'cancelled' ? (
        <StagesCard of={{ orderId: id }} currency={o.currency} ready can={can} />
      ) : null}
      <Card title="Invoices from this order">
        {o.invoices.length === 0 ? <Empty>None yet.</Empty> : null}
        <ul className="list">
          {o.invoices.map((i) => (
            <li key={i.id}>
              <a href={`#/money/${i.id}`}>INV-{i.number}</a> <Badge>{i.status}</Badge>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
