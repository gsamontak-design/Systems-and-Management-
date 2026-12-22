import { useState } from 'react';
import { call, day, money, when } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { MoneyTabs } from './Money.js';

type Can = (op: string) => boolean;

interface Shop {
  id: string;
  kind: 'shopify' | 'woocommerce' | 'etsy';
  name: string;
  address: string;
  connected: boolean;
  complete: boolean;
  checkedAt: string | null;
  problem: string | null;
  orders: number;
  tellsBaskets: boolean;
  basketTemplateId: string | null;
  basketHours: number;
  baskets: { open: number; mayNot: number; emailed: number } | null;
}

interface ShopOrder {
  id: string;
  shop: string;
  number: string;
  contactId: string | null;
  contactName: string | null;
  currency: string;
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  cancelled: boolean;
  items: { name: string; quantity: number }[];
  orderedAt: string;
}

interface ShopKind {
  name: string;
  steps: string[];
  fields: { key: string; label: string; placeholder: string; secret?: boolean }[];
  comesIn: string;
}

const KINDS: Record<'shopify' | 'woocommerce', ShopKind> = {
  shopify: {
    name: 'Shopify',
    steps: [
      'In Shopify’s Dev Dashboard, make an app for your own shop.',
      'Give it these rights: read_customers, read_orders, read_products.',
      'Ask there for protected customer data: name, email and phone.',
      'Install the app on your shop. Then copy its Client ID and secret here.',
    ],
    fields: [
      { key: 'address', label: 'Your shop’s address', placeholder: 'your-shop.myshopify.com' },
      { key: 'clientId', label: 'Client ID', placeholder: '' },
      { key: 'secret', label: 'Client secret', placeholder: '', secret: true },
    ],
    comesIn:
      'Orders, customers, products and baskets left behind. Shopify gives an app like this the orders of the last 60 days, and every new one from then on. Someone is signed up for marketing emails only when Shopify says they agreed.',
  },
  woocommerce: {
    name: 'WooCommerce',
    steps: [
      'In WordPress, open WooCommerce > Settings > Advanced > REST API.',
      'Press “Add key”, choose “Read” as the permission, and make the key.',
      'Copy both parts here. WordPress shows them once.',
    ],
    fields: [
      { key: 'address', label: 'Your shop’s website', placeholder: 'https://your-shop.com' },
      { key: 'key', label: 'Consumer key', placeholder: 'ck_…' },
      { key: 'secret', label: 'Consumer secret', placeholder: 'cs_…', secret: true },
    ],
    comesIn:
      'All orders, customers and products. WooCommerce does not say who agreed to marketing emails, or which baskets were left behind, so nobody is signed up and no basket emails are sent.',
  },
};

function ConnectForm({
  kind,
  onDone,
}: {
  kind: 'shopify' | 'woocommerce';
  onDone: (id: string | null) => void;
}) {
  const [keys, setKeys] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const k = KINDS[kind];
  return (
    <form
      className="form-grid"
      aria-label={`Connect ${k.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const given = Object.fromEntries(Object.entries(keys).filter(([, v]) => v.trim() !== ''));
          const shop = await call<Shop>('connectShop', { kind, keys: given });
          onDone(shop.id);
        });
      }}
    >
      <ol className="muted">
        {k.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {k.fields.map((f) => (
        <Field key={f.key} label={f.label}>
          <input
            {...(f.secret === true ? { type: 'password', autoComplete: 'new-password' } : {})}
            placeholder={f.placeholder}
            // An older Shopify app has one lasting key and no Client ID.
            required={f.key !== 'clientId'}
            value={keys[f.key] ?? ''}
            onChange={(e) => {
              setKeys({ ...keys, [f.key]: e.target.value });
            }}
          />
        </Field>
      ))}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Trying the keys…' : `Connect ${k.name}`}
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
  );
}

/** The email about a basket left behind: off until the owner switches it on. */
function BasketEmail({ shop, can, reload }: { shop: Shop; can: Can; reload: () => void }) {
  const [on, setOn] = useState(shop.basketTemplateId !== null);
  const [hours, setHours] = useState(String(shop.basketHours));
  const { busy, error, run } = useAction();
  const save = (next: { on: boolean; hours: string }) => {
    setOn(next.on);
    setHours(next.hours);
    void run(() =>
      call('setBasketEmail', { id: shop.id, email: { on: next.on, hours: Number(next.hours) } }),
    ).then((ok) => {
      if (!ok) setOn(shop.basketTemplateId !== null);
      reload();
    });
  };
  const n = shop.baskets;
  return (
    <>
      <label className="check">
        <input
          type="checkbox"
          checked={on}
          disabled={busy || !can('setBasketEmail')}
          onChange={(e) => {
            save({ on: e.target.checked, hours });
          }}
        />
        Send one email about a basket left behind
      </label>
      <Field label="Send it after">
        <select
          value={hours}
          disabled={busy || !can('setBasketEmail')}
          onChange={(e) => {
            save({ on, hours: e.target.value });
          }}
        >
          {[...new Set([1, 4, 24, 48, shop.basketHours])]
            .sort((a, b) => a - b)
            .map((h) => (
              <option key={h} value={h}>
                {h === 1 ? '1 hour' : `${String(h)} hours`}
              </option>
            ))}
        </select>
      </Field>
      <p className="muted small">
        Only to people who agreed to marketing emails, once for each basket, at most once a week,
        and never after they bought. What was in the basket and a link back to it are put under your
        text.{' '}
        {shop.basketTemplateId === null ? null : (
          <a href={`#/emails/${shop.basketTemplateId}`}>Change the email</a>
        )}
      </p>
      {n === null ? null : (
        <p className="muted small">
          Baskets left in the last 3 days: {n.open}. People among them who may not be emailed:{' '}
          {n.mayNot}. Emails sent so far: {n.emailed}.
        </p>
      )}
      <ErrorNote error={error} />
    </>
  );
}

function ShopCard({ shop, can, reload }: { shop: Shop; can: Can; reload: () => void }) {
  const check = useAction();
  return (
    <Card title={shop.name}>
      <div className="row spread">
        <span className="muted">
          {shop.kind === 'etsy' ? 'From Etsy’s files' : `${KINDS[shop.kind].name}, ${shop.address}`}
        </span>
        {shop.kind === 'etsy' ? null : (
          <Badge tone={shop.connected ? 'good' : 'plain'}>
            {shop.connected ? 'Connected' : 'Not connected'}
          </Badge>
        )}
      </div>
      <p>
        Orders in SAM: <strong>{shop.orders}</strong>
        <span className="muted">
          {shop.checkedAt === null ? '' : `, last looked ${when(shop.checkedAt)}`}
        </span>
      </p>
      {shop.problem === null ? null : <p className="error">{shop.problem}</p>}
      <ErrorNote error={shop.problem === null ? check.error : null} />
      {shop.connected ? (
        <>
          {shop.complete || check.busy ? null : (
            <p className="muted">Not everything came in yet. SAM goes on by itself.</p>
          )}
          {check.busy ? (
            <p role="status">Looking at the shop. The first time can take a while.</p>
          ) : null}
          {shop.tellsBaskets ? <BasketEmail shop={shop} can={can} reload={reload} /> : null}
          {can('syncShop') ? (
            <div className="row">
              <button
                type="button"
                disabled={check.busy}
                onClick={() => {
                  void check.run(() => call('syncShop', { id: shop.id })).then(reload);
                }}
              >
                Check the shop now
              </button>
              <ActionButton
                label="Disconnect"
                run={() => call('disconnectShop', { id: shop.id })}
                confirm={`Disconnect ${shop.name}? What came in stays in SAM. Nothing new comes in.`}
                done={reload}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}

function EtsyFile({ onAdded }: { onAdded: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <>
      <p className="muted">
        Etsy only lets programs in that are registered with Etsy, and SAM is not. You can add Etsy’s
        own file instead: in Shop Manager, open Settings &gt; Options &gt; Download data, and
        download “Orders” as CSV. Adding a newer file later brings in what is new and what was sent
        back. The file has no email addresses, so the orders are counted without a customer.
      </p>
      <Field label="Etsy’s orders file">
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file === undefined) return;
            setNote(null);
            void run(async () => {
              const r = await call<{ added: number; changed: number }>('addEtsyFile', {
                csv: await file.text(),
              });
              setNote(`New orders: ${String(r.added)}. Changed orders: ${String(r.changed)}.`);
              onAdded();
            });
          }}
        />
      </Field>
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={error} />
    </>
  );
}

/** One order as a line: what was bought, and what was paid and sent back. */
function OrderPay({ o }: { o: ShopOrder }) {
  return (
    <>
      {money(o.totalCents, o.currency)}{' '}
      {o.cancelled ? (
        <Badge>Cancelled</Badge>
      ) : o.paidCents === 0 ? (
        <Badge tone="warn">Not paid</Badge>
      ) : null}
      {o.refundedCents > 0 ? (
        <span className="muted"> {money(o.refundedCents, o.currency)} sent back</span>
      ) : null}
    </>
  );
}
const itemsOf = (o: ShopOrder) =>
  o.items.map((i) => (i.quantity === 1 ? i.name : `${i.name} × ${String(i.quantity)}`)).join(', ');

/** What someone bought in the online shop, on their own page. */
export function ShopOrdersCard({ contactId }: { contactId: string }) {
  const r = useLoad<ShopOrder[]>('shopOrders', { contactId });
  if (r.data === null || r.data.length === 0) return <ErrorNote error={r.error} />;
  return (
    <Card title="Online shop orders">
      <ul className="list">
        {r.data.map((o) => (
          <li key={o.id}>
            <strong>{o.number}</strong> {day(o.orderedAt)}: {itemsOf(o)}, <OrderPay o={o} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function Shops({ can }: { can: Can }) {
  const shops = useLoad<Shop[]>('shops');
  const orders = useLoad<ShopOrder[]>('shopOrders');
  const [adding, setAdding] = useState<'shopify' | 'woocommerce' | null>(null);
  const first = useAction();
  const reload = () => {
    shops.reload();
    orders.reload();
  };
  if (shops.data === null) {
    return shops.error === null ? <Loading what="shops" /> : <ErrorNote error={shops.error} />;
  }
  return (
    <>
      <Header title="Online shops" />
      <MoneyTabs current="shops" can={can} />
      <p className="muted">
        Orders, customers and products from your online shop come into SAM. SAM only reads: it never
        changes anything in the shop. Paid orders count in “Money in”, once each, less what was sent
        back. Don’t make invoices in SAM for them too.
      </p>
      {first.busy ? (
        <p role="status">Bringing in what is in the shop. The first time can take a while.</p>
      ) : null}
      {shops.data.map((s) => (
        <ShopCard key={`${s.id} ${String(s.connected)}`} shop={s} can={can} reload={reload} />
      ))}
      {can('connectShop') ? (
        <Card title="Add a shop">
          {(['shopify', 'woocommerce'] as const).map((kind) => (
            <div className="connection" key={kind}>
              <strong>{KINDS[kind].name}</strong>
              <p className="muted">{KINDS[kind].comesIn}</p>
              {adding === kind ? (
                <ConnectForm
                  kind={kind}
                  onDone={(id) => {
                    setAdding(null);
                    if (id === null) return;
                    shops.reload();
                    void first.run(() => call('syncShop', { id })).then(reload);
                  }}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setAdding(kind);
                  }}
                >
                  Connect {KINDS[kind].name}
                </button>
              )}
            </div>
          ))}
          <div className="connection">
            <strong>Etsy</strong>
            <EtsyFile onAdded={reload} />
          </div>
        </Card>
      ) : null}
      <Card title="Newest orders">
        <ErrorNote error={orders.error} />
        {orders.data === null || orders.data.length === 0 ? (
          <Empty>No orders yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Customer</th>
                <th>Bought</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.data.map((o) => (
                <tr key={o.id}>
                  <td>
                    {o.number}
                    <br />
                    <span className="muted small">
                      {o.shop}, {day(o.orderedAt)}
                    </span>
                  </td>
                  <td>
                    {o.contactId === null ? (
                      <span className="muted">Not known</span>
                    ) : (
                      <a href={`#/contacts/${o.contactId}`}>{o.contactName ?? 'No name'}</a>
                    )}
                  </td>
                  <td>{itemsOf(o)}</td>
                  <td>
                    <OrderPay o={o} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
