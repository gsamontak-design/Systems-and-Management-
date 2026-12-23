import { useState } from 'react';
import {
  call,
  day,
  ownMoney,
  when,
  type ProductStock,
  type PurchaseOrder,
  type StockMovement,
  type StockPlace,
  type Supplier,
} from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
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
import { MoneyTabs } from './Money.js';
import { MoveForm, placeOptions, PlacesCard, ScanCard, WhereItIs } from './StockPlaces.js';

type Can = (op: string) => boolean;

/** Stock on hand, the suppliers it comes from, and the orders sent to them. */

// ---------------------------------------------------------------- Stock

const REASON: Record<StockMovement['reason'], string> = {
  sold: 'Sold',
  used: 'Used',
  damaged: 'Damaged or lost',
  returned: 'Came back',
  counted: 'Counted',
  received: 'Received',
  moved: 'Moved',
};
const REASONS = (['sold', 'used', 'damaged', 'returned', 'counted'] as const).map((value) => ({
  value,
  label: value === 'counted' ? 'Counted (type how many there are)' : REASON[value],
}));

export function Stock({ can }: { can: Can }) {
  const list = useLoad<ProductStock[]>('stock');
  const products = useLoad<{ id: string; name: string }[]>('products');
  const places = useLoad<StockPlace[]>('stockPlaces');
  const [open, setOpen] = useState<string | null>(null);
  const action = useAction();
  const [notCounted, setNotCounted] = useState<string | null>(null);
  const chosen = list.data?.find((p) => p.productId === open);
  const free = (products.data ?? []).filter((p) => !list.data?.some((s) => s.productId === p.id));
  return (
    <>
      <Header title="Stock">
        {can('saveStockSettings') && free.length > 0 ? (
          <select
            aria-label="Count a product"
            value=""
            disabled={action.busy}
            onChange={(e) => {
              const productId = e.target.value;
              void action
                .run(() => call('saveStockSettings', { productId, settings: { tracked: true } }))
                .then((ok) => {
                  if (!ok) return;
                  setOpen(productId);
                  list.reload();
                });
            }}
          >
            <option value="">Count a product…</option>
            {free.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
      </Header>
      <MoneyTabs current="stock" can={can} />
      <p className="muted">
        How many of each product you have. Every change is written down with a reason; purchase
        orders add what arrives. Issuing an invoice takes out what it sells, and voiding or
        crediting it puts it back, so don’t write those sales down by hand too.
      </p>
      <ErrorNote error={action.error ?? list.error ?? places.error} />
      <ScanCard
        products={products.data ?? []}
        can={can}
        found={(productId) => {
          setNotCounted(
            list.data?.some((p) => p.productId === productId) === true
              ? null
              : (products.data?.find((p) => p.id === productId)?.name ?? null),
          );
          setOpen(productId);
        }}
      />
      {notCounted === null || chosen !== undefined ? null : (
        <p role="status">
          Stock isn’t counted for {notCounted}. Choose it under “Count a product…” above to start.
        </p>
      )}
      {list.data === null ? (
        <Loading what="stock" />
      ) : list.data.length === 0 ? (
        <Empty>No product is counted yet. Add products first, then choose one above.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Product</th>
              <th>Code</th>
              <th>In stock</th>
              <th>Warn at</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((p) => (
              <tr key={p.productId}>
                <td>{p.name}</td>
                <td>{p.sku ?? '—'}</td>
                <td>
                  {p.onHand} {p.low ? <Badge tone="bad">Low</Badge> : null}{' '}
                  <WhereItIs stock={p} places={places.data} />
                </td>
                <td>{p.lowLevel ?? '—'}</td>
                <td>
                  <button
                    type="button"
                    className="small"
                    aria-label={`Open stock of ${p.name}`}
                    onClick={() => {
                      setOpen(p.productId);
                    }}
                  >
                    Open
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {chosen === undefined ? null : (
        <StockCard
          key={chosen.productId}
          stock={chosen}
          places={places.data ?? []}
          can={can}
          saved={list.reload}
          stopped={() => {
            setOpen(null);
            list.reload();
          }}
        />
      )}
      {places.data === null ? null : (
        <PlacesCard places={places.data} can={can} saved={places.reload} />
      )}
    </>
  );
}

function StockCard({
  stock: p,
  places,
  can,
  saved,
  stopped,
}: {
  stock: ProductStock;
  places: StockPlace[];
  can: Can;
  saved: () => void;
  stopped: () => void;
}) {
  const moves = useLoad<StockMovement[]>('stockMovements', { productId: p.productId }, [
    p.onHand,
    p.places,
  ]);
  // A new form after each save, so the last amount isn't sent twice by accident.
  const [round, setRound] = useState(0);
  const several = placeOptions(places);
  return (
    <Card title={`${p.name}: ${String(p.onHand)} in stock`}>
      {can('recordStockMovement') ? (
        <SpecForm
          key={round}
          specs={[
            { key: 'reason', label: 'Reason', type: 'select', required: true, options: REASONS },
            { key: 'quantity', label: 'Quantity', type: 'number', required: true },
            ...(several.length < 2
              ? []
              : [
                  {
                    key: 'placeId',
                    label: 'Which place',
                    type: 'select' as const,
                    required: true,
                    options: several,
                  },
                ]),
            { key: 'note', label: 'Note' },
          ]}
          initial={{ reason: 'sold', placeId: several[0]?.value ?? '' }}
          submit="Save stock change"
          onSubmit={async (v) => {
            await call('recordStockMovement', { movement: { ...v, productId: p.productId } });
            setRound(round + 1);
            saved();
          }}
        />
      ) : null}
      {can('moveStock') ? <MoveForm stock={p} places={places} saved={saved} /> : null}
      {can('saveStockSettings') ? (
        <>
          <SpecForm
            specs={[{ key: 'lowLevel', label: 'Warn when this many are left', type: 'number' }]}
            initial={{ lowLevel: p.lowLevel === null ? '' : String(p.lowLevel) }}
            submit="Save warning"
            onSubmit={async (v) => {
              await call('saveStockSettings', {
                productId: p.productId,
                settings: { lowLevel: v.lowLevel ?? null },
              });
              saved();
            }}
          />
          <ActionButton
            label="Stop counting"
            run={() =>
              call('saveStockSettings', { productId: p.productId, settings: { tracked: false } })
            }
            done={stopped}
          />
        </>
      ) : null}
      <ErrorNote error={moves.error} />
      {moves.data?.length === 0 ? <Empty>No changes yet.</Empty> : null}
      <ul className="plain" aria-label="Stock changes">
        {moves.data?.map((m) => (
          <li key={m.id}>
            <strong>
              {m.quantity > 0 ? '+' : '−'}
              {Math.abs(m.quantity)}
            </strong>{' '}
            {REASON[m.reason]}{' '}
            {places.length < 2 ? null : `${m.quantity > 0 ? 'into' : 'from'} ${m.placeName}`}{' '}
            {m.orderId === null ? null : (
              <a href={`#/purchase-orders/${m.orderId}`}>order {m.orderNumber}</a>
            )}{' '}
            {m.invoiceId === null ? null : (
              <a href={`#/money/${m.invoiceId}`}>INV-{m.invoiceNumber}</a>
            )}{' '}
            {m.note}{' '}
            <span className="muted small">
              {when(m.createdAt)}
              {m.byName === null ? '' : ` · ${m.byName}`}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------- Suppliers

const SUPPLIER_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Supplier name', required: true },
  { key: 'email', label: 'Email', type: 'email' },
  { key: 'phone', label: 'Phone' },
  { key: 'website', label: 'Website' },
  { key: 'notes', label: 'Notes', type: 'textarea', wide: true },
];

export function Suppliers({ can }: { can: Can }) {
  const [archived, setArchived] = useState(false);
  const list = useLoad<Supplier[]>('suppliers', { includeArchived: archived });
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null);
  const s = editing === 'new' ? null : editing;
  return (
    <>
      <Header title="Suppliers">
        <label className="check">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => {
              setArchived(e.target.checked);
            }}
          />
          Show archived
        </label>
        {can('createSupplier') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New supplier
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="suppliers" can={can} />
      {editing === null ? null : (
        <Card title={s === null ? 'New supplier' : `Edit ${s.name}`}>
          <SpecForm
            key={s?.id ?? 'new'}
            specs={SUPPLIER_FIELDS}
            initial={
              s === null
                ? {}
                : {
                    name: s.name,
                    email: s.email ?? '',
                    phone: s.phone ?? '',
                    website: s.website ?? '',
                    notes: s.notes ?? '',
                  }
            }
            submit="Save supplier"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={async (v) => {
              const cleared = { email: null, phone: null, website: null, notes: null };
              await (s === null
                ? call('createSupplier', { supplier: v })
                : call('updateSupplier', { id: s.id, patch: { ...cleared, ...v } }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="suppliers" />
      ) : list.data.length === 0 ? (
        <Empty>No suppliers yet. Add who you buy from to send them orders.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Supplier</th>
              <th>Email</th>
              <th>Phone</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((x) => (
              <tr key={x.id}>
                <td>
                  {x.name} {x.archivedAt === null ? null : <Badge>archived</Badge>}
                </td>
                <td>{x.email ?? '—'}</td>
                <td>{x.phone ?? '—'}</td>
                <td className="row">
                  {can('updateSupplier') ? (
                    <>
                      <button
                        type="button"
                        className="small"
                        aria-label={`Edit ${x.name}`}
                        onClick={() => {
                          setEditing(x);
                        }}
                      >
                        Edit
                      </button>
                      <ActionButton
                        label={x.archivedAt === null ? 'Archive' : 'Bring back'}
                        run={() =>
                          call('updateSupplier', {
                            id: x.id,
                            patch: { archived: x.archivedAt === null },
                          })
                        }
                        done={list.reload}
                      />
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Purchase orders

const ORDER_STATUS: Record<PurchaseOrder['status'], [string, string]> = {
  draft: ['Draft', 'plain'],
  ordered: ['Ordered', 'warn'],
  part_received: ['Partly arrived', 'warn'],
  received: ['Arrived', 'good'],
  cancelled: ['Cancelled', 'bad'],
};
function OrderBadge({ status }: { status: PurchaseOrder['status'] }) {
  const [label, tone] = ORDER_STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function PurchaseOrders({ can }: { can: Can }) {
  const list = useLoad<PurchaseOrder[]>('purchaseOrders');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Purchase orders">
        {can('createPurchaseOrder') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New order
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="purchase-orders" can={can} />
      {adding ? (
        <Card title="New order">
          <OrderForm
            cancel={() => {
              setAdding(false);
            }}
            save={async (order) => {
              const o = await call<PurchaseOrder>('createPurchaseOrder', { order });
              go(`/purchase-orders/${o.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="orders" />
      ) : list.data.length === 0 ? (
        <Empty>No purchase orders yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Order</th>
              <th>Supplier</th>
              <th>Expected</th>
              <th>Total</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((o) => (
              <tr key={o.id}>
                <td>
                  <a href={`#/purchase-orders/${o.id}`}>Order {o.number}</a>
                </td>
                <td>{o.supplierName}</td>
                <td>{o.expectedOn === null ? '—' : day(o.expectedOn)}</td>
                <td>{ownMoney(o.totalCents, o.currency)}</td>
                <td>
                  <OrderBadge status={o.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

interface DraftLine {
  productId: string;
  name: string;
  quantity: string;
  unitCost: string;
}
const EMPTY_LINE: DraftLine = { productId: '', name: '', quantity: '1', unitCost: '' };

function OrderForm({
  order,
  save,
  cancel,
}: {
  order?: PurchaseOrder;
  save: (order: Record<string, unknown>) => Promise<unknown>;
  cancel: () => void;
}) {
  const suppliers = useLoad<Supplier[]>('suppliers');
  const products = useLoad<{ id: string; name: string }[]>('products');
  const places = placeOptions(useLoad<StockPlace[]>('stockPlaces').data);
  const [lines, setLines] = useState<DraftLine[]>(
    order?.lines.map((l) => ({
      productId: l.productId ?? '',
      name: l.name,
      quantity: String(l.quantity),
      unitCost: (l.unitCostCents / 100).toFixed(2),
    })) ?? [EMPTY_LINE],
  );
  const change = (i: number, patch: Partial<DraftLine>) => {
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  };
  return (
    <SpecForm
      specs={[
        {
          key: 'supplierId',
          label: 'Supplier',
          type: 'select',
          options: suppliers.data?.map((s) => ({ value: s.id, label: s.name })) ?? [],
        },
        { key: 'expectedOn', label: 'Expected on', type: 'date' },
        { key: 'currency', label: 'Currency (empty: your own)' },
        ...(places.length < 2
          ? []
          : [
              {
                key: 'placeId',
                label: 'Goods go to',
                type: 'select' as const,
                required: true,
                options: places,
              },
            ]),
        { key: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      initial={{
        supplierId: order?.supplierId ?? '',
        expectedOn: order?.expectedOn ?? '',
        currency: order?.currency ?? '',
        placeId: order?.placeId ?? 'main',
        notes: order?.notes ?? '',
      }}
      submit="Save order"
      onCancel={cancel}
      onSubmit={(v) => {
        if (v.supplierId === undefined) {
          throw new Error('Choose a supplier. Add one on the Suppliers page if the list is empty.');
        }
        return save({
          ...(order === undefined ? {} : { expectedOn: null, notes: null }),
          ...v,
          lines: lines.map((l) => ({
            ...(l.productId === '' ? {} : { productId: l.productId }),
            ...(l.name.trim() === '' ? {} : { name: l.name }),
            quantity: Number(l.quantity),
            unitCost: Number(l.unitCost),
          })),
        });
      }}
    >
      <div className="wide">
        <p className="muted small">
          On each line: the product, what to call it, how many, and the cost of one.
        </p>
        {lines.map((l, i) => {
          const n = String(i + 1);
          return (
            <div key={i} className="row">
              <select
                aria-label={`Product on line ${n}`}
                value={l.productId}
                onChange={(e) => {
                  const p = products.data?.find((x) => x.id === e.target.value);
                  change(i, { productId: e.target.value, name: p?.name ?? '' });
                }}
              >
                <option value="">Something else</option>
                {products.data?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Description of line ${n}`}
                placeholder="What you are buying"
                value={l.name}
                onChange={(e) => {
                  change(i, { name: e.target.value });
                }}
              />
              <input
                type="number"
                min={1}
                required
                aria-label={`Quantity on line ${n}`}
                value={l.quantity}
                onChange={(e) => {
                  change(i, { quantity: e.target.value });
                }}
              />
              <input
                type="number"
                min={0}
                step="any"
                required
                placeholder="Cost each"
                aria-label={`Cost each on line ${n}`}
                value={l.unitCost}
                onChange={(e) => {
                  change(i, { unitCost: e.target.value });
                }}
              />
              {lines.length === 1 ? null : (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove line ${n}`}
                  onClick={() => {
                    setLines(lines.filter((_, j) => j !== i));
                  }}
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
        <button
          type="button"
          onClick={() => {
            setLines([...lines, EMPTY_LINE]);
          }}
        >
          Add a line
        </button>
      </div>
    </SpecForm>
  );
}

export function PurchaseOrderPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<PurchaseOrder>('purchaseOrder', { id });
  const [editing, setEditing] = useState(false);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="order" />;
  const o = data.data;
  const draft = o.status === 'draft';
  const waiting = o.status === 'ordered' || o.status === 'part_received';
  return (
    <>
      <Header title={`Order ${String(o.number)}`}>
        <OrderBadge status={o.status} />
        {draft && can('placePurchaseOrder') ? (
          <>
            <button
              type="button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              Edit
            </button>
            <ActionButton
              primary
              label="Mark as ordered"
              run={() => call('placePurchaseOrder', { id })}
              done={() => {
                setEditing(false);
                data.reload();
              }}
            />
          </>
        ) : null}
        {waiting && can('cancelPurchaseOrder') ? (
          <ActionButton
            label="Cancel order"
            confirm="Cancel this order? What has already arrived stays in stock."
            run={() => call('cancelPurchaseOrder', { id })}
            done={data.reload}
          />
        ) : null}
        {draft && can('deletePurchaseOrder') ? (
          <ActionButton
            label="Delete"
            confirm="Delete this draft order?"
            run={() => call('deletePurchaseOrder', { id })}
            done={() => {
              go('/purchase-orders');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/purchase-orders">← All orders</a>
      </p>
      {editing ? (
        <Card title="Edit order">
          <OrderForm
            order={o}
            cancel={() => {
              setEditing(false);
            }}
            save={async (patch) => {
              await call('updatePurchaseOrder', { id, patch });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title={o.supplierName}>
          <p className="muted">
            {o.expectedOn === null ? 'No expected date' : `Expected ${day(o.expectedOn)}`} · goes to{' '}
            {o.placeName}
          </p>
          {o.notes === null ? null : <p className="pre">{o.notes}</p>}
          <table className="table">
            <thead>
              <tr>
                <th>What</th>
                <th>Ordered</th>
                <th>Arrived</th>
                <th>Cost each</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {o.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.name}</td>
                  <td>{l.quantity}</td>
                  <td>{l.received}</td>
                  <td>{ownMoney(l.unitCostCents, o.currency)}</td>
                  <td>{ownMoney(l.unitCostCents * l.quantity, o.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            <strong>Total {ownMoney(o.totalCents, o.currency)}</strong>
          </p>
        </Card>
      )}
      {waiting && can('receivePurchaseOrder') ? (
        <ReceiveCard key={o.lines.map((l) => l.received).join()} order={o} saved={data.reload} />
      ) : null}
    </>
  );
}

/** What arrived. Counted products go into stock; the server refuses the same delivery twice. */
function ReceiveCard({ order: o, saved }: { order: PurchaseOrder; saved: () => void }) {
  const open = o.lines.filter((l) => l.received < l.quantity);
  const [arrived, setArrived] = useState<Record<string, string>>(
    Object.fromEntries(open.map((l) => [l.id, String(l.quantity - l.received)])),
  );
  const action = useAction();
  const lines = open
    .map((l) => ({
      lineId: l.id,
      quantity: Number(arrived[l.id]),
      alreadyReceived: l.received,
    }))
    .filter((l) => l.quantity !== 0);
  return (
    <Card title="What arrived">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(() => call('receivePurchaseOrder', { id: o.id, lines })).then(saved);
        }}
      >
        {open.map((l) => (
          <Field key={l.id} label={`${l.name} (${String(l.quantity - l.received)} to come)`}>
            <input
              type="number"
              min={0}
              max={l.quantity - l.received}
              value={arrived[l.id] ?? ''}
              onChange={(e) => {
                setArrived({ ...arrived, [l.id]: e.target.value });
              }}
            />
          </Field>
        ))}
        <ErrorNote error={action.error} />
        <button type="submit" className="primary" disabled={action.busy || lines.length === 0}>
          Record delivery
        </button>
      </form>
    </Card>
  );
}
