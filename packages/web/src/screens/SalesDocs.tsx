import { useState } from 'react';
import {
  call,
  day,
  downloadFrom,
  ownMoney,
  type CreditNote,
  type Invoice,
  type PriceList,
} from '../api.js';
import { CurrencyInput } from '../currency.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** Saves a quote, invoice or credit note as a PDF. */
export function PdfButton({ op, id, name }: { op: string; id: string; name: string }) {
  return (
    <ActionButton
      label={`Download ${name} PDF`}
      run={() => downloadFrom(op, { id }, `${name}.pdf`)}
    />
  );
}

/** The price SAM will use for a picked product, unless one is typed over it. */
export function LinePrice({
  label,
  value,
  onChange,
  productId,
  quantity,
  contactId,
  currency,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  productId: string;
  quantity: string;
  contactId: string;
  currency: string;
}) {
  const n = Number(quantity);
  const price = useLoad<{ unitPriceCents: number | null; priceList: string | null }>(
    productId === '' || !(n > 0) ? null : 'priceFor',
    {
      productId,
      quantity: n,
      ...(contactId === '' ? {} : { contactId }),
      ...(currency === '' ? {} : { currency }),
    },
  );
  const found = productId === '' ? null : price.data;
  return (
    <>
      <input
        aria-label={label}
        type="number"
        min="0"
        step="0.01"
        placeholder={
          found?.unitPriceCents == null ? undefined : (found.unitPriceCents / 100).toFixed(2)
        }
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      {found === null ? null : (
        <span className="muted small">
          {value !== ''
            ? 'Your own price'
            : found.unitPriceCents === null
              ? 'No exchange rate, so type a price'
              : (found.priceList ?? 'Normal price')}
        </span>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Price lists

interface PriceRow {
  productId: string;
  minQuantity: string;
  unitPrice: string;
}
interface Named {
  id: string;
  name: string;
}

export function PriceListsCard({ products, can }: { products: Named[]; can: Can }) {
  const lists = useLoad<PriceList[]>('priceLists');
  const [open, setOpen] = useState<PriceList | 'new' | null>(null);
  const nameOf = (id: string) => products.find((p) => p.id === id)?.name ?? 'a retired product';
  return (
    <Card
      title="Price lists"
      actions={
        can('savePriceList') ? (
          <button
            type="button"
            onClick={() => {
              setOpen('new');
            }}
          >
            New price list
          </button>
        ) : undefined
      }
    >
      <p className="muted">
        Give some customers their own prices. Choose the list on a company&apos;s page, and quotes
        and invoices for its people use it. Products not on the list keep their normal price.
      </p>
      {open === null ? null : (
        <PriceListForm
          key={open === 'new' ? 'new' : open.id}
          list={open === 'new' ? null : open}
          products={products}
          done={() => {
            setOpen(null);
            lists.reload();
          }}
        />
      )}
      <ErrorNote error={lists.error} />
      {lists.data?.length === 0 ? <Empty>No price lists yet.</Empty> : null}
      <ul className="list">
        {lists.data?.map((l) => (
          <li key={l.id}>
            <strong>{l.name}</strong> <span className="muted">({l.currency})</span> · used by{' '}
            {l.companies} {l.companies === 1 ? 'company' : 'companies'}
            <ul>
              {l.prices.map((p) => (
                <li key={`${p.productId} ${String(p.minQuantity)}`}>
                  {nameOf(p.productId)}: {ownMoney(p.unitPriceCents, l.currency)}
                  {p.minQuantity > 1 ? ` each from ${String(p.minQuantity)}` : ''}
                </li>
              ))}
            </ul>
            <div className="row">
              {can('savePriceList') ? (
                <button
                  type="button"
                  className="small"
                  aria-label={`Change ${l.name}`}
                  onClick={() => {
                    setOpen(l);
                  }}
                >
                  Change
                </button>
              ) : null}
              {can('deletePriceList') ? (
                <ActionButton
                  label="Delete list"
                  confirm={`Delete ${l.name}? Its companies go back to normal prices.`}
                  run={() => call('deletePriceList', { id: l.id })}
                  done={lists.reload}
                />
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function PriceListForm({
  list,
  products,
  done,
}: {
  list: PriceList | null;
  products: Named[];
  done: () => void;
}) {
  const blank: PriceRow = { productId: '', minQuantity: '1', unitPrice: '' };
  const [name, setName] = useState(list?.name ?? '');
  const [currency, setCurrency] = useState(list?.currency ?? '');
  const [rows, setRows] = useState<PriceRow[]>(
    list === null
      ? [blank]
      : list.prices.map((p) => ({
          productId: p.productId,
          minQuantity: String(p.minQuantity),
          unitPrice: (p.unitPriceCents / 100).toFixed(2),
        })),
  );
  const { busy, error, run } = useAction();
  const set = (i: number, patch: Partial<PriceRow>) => {
    setRows(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('savePriceList', {
            ...(list === null ? {} : { id: list.id }),
            priceList: {
              name,
              ...(currency === '' ? {} : { currency }),
              prices: rows
                .filter((r) => r.productId !== '')
                .map((r) => ({
                  productId: r.productId,
                  minQuantity: Number(r.minQuantity),
                  unitPrice: Number(r.unitPrice),
                })),
            },
          }),
        ).then((ok) => {
          if (ok) done();
        });
      }}
    >
      <div className="form-grid">
        <Field label="Price list name">
          <input
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="Price list currency">
          <CurrencyInput value={currency} onChange={setCurrency} placeholder="Home currency" />
        </Field>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Product</th>
            <th>From how many</th>
            <th>Price each</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const n = String(i + 1);
            return (
              <tr key={i}>
                <td>
                  <select
                    aria-label={`Price ${n} product`}
                    value={r.productId}
                    onChange={(e) => {
                      set(i, { productId: e.target.value });
                    }}
                  >
                    <option value="">Choose a product</option>
                    {r.productId === '' || products.some((p) => p.id === r.productId) ? null : (
                      <option value={r.productId}>a retired product</option>
                    )}
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    aria-label={`Price ${n} from how many`}
                    type="number"
                    min="0"
                    step="any"
                    required
                    value={r.minQuantity}
                    onChange={(e) => {
                      set(i, { minQuantity: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <input
                    aria-label={`Price ${n} each`}
                    type="number"
                    min="0"
                    step="0.01"
                    required={r.productId !== ''}
                    value={r.unitPrice}
                    onChange={(e) => {
                      set(i, { unitPrice: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="small"
                    aria-label={`Remove price ${n}`}
                    onClick={() => {
                      setRows(rows.filter((_, k) => k !== i));
                    }}
                  >
                    ✕
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">
        For a lower price when they buy more, add the product again with a higher “from how many”.
      </p>
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="button"
          onClick={() => {
            setRows([...rows, blank]);
          }}
        >
          Add price
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Save price list
        </button>
        <button type="button" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Credit notes

/** Credit notes on an issued invoice: see them, download them, and give a new one. */
export function CreditNotesCard({
  invoice,
  can,
  done,
}: {
  invoice: Invoice & { lines: { id: string; name: string; quantity: number }[] };
  can: Can;
  done: () => void;
}) {
  const notes = useLoad<CreditNote[]>('creditNotes', { invoiceId: invoice.id });
  const [kind, setKind] = useState<'all' | 'lines' | 'amount' | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(true);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const left = invoice.totalCents - invoice.creditedCents;
  const refund = (notes.data ?? []).reduce((n, c) => n + c.refundCents, 0);
  return (
    <Card title="Credit notes">
      <p className="muted">
        A credit note takes money off an invoice that was already issued. The invoice itself stays
        as it is.
      </p>
      <ErrorNote error={notes.error} />
      <ul className="list">
        {notes.data?.map((c) => (
          <li key={c.id}>
            <strong>CN-{c.number}</strong> {ownMoney(c.totalCents, c.currency)} on{' '}
            {day(c.issueDate)}
            {c.reason === null ? '' : `: ${c.reason}`}{' '}
            <PdfButton op="creditNotePdf" id={c.id} name={`CN-${String(c.number)}`} />
          </li>
        ))}
      </ul>
      {refund === 0 ? null : (
        <p role="status">
          The customer had already paid {ownMoney(refund, invoice.currency)} of this. For a credit
          note SAM does not move money: send the refund yourself, from your bank. If they paid by
          card through Stripe, use Card refunds on this page.
        </p>
      )}
      {kind === null ? (
        left > 0 && can('createCreditNote') ? (
          <button
            type="button"
            onClick={() => {
              setKind('all');
            }}
          >
            New credit note
          </button>
        ) : null
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('createCreditNote', {
                invoiceId: invoice.id,
                creditNote: {
                  ...(reason.trim() === '' ? {} : { reason }),
                  ...(kind === 'amount' ? { amount: Number(amount) } : { restock }),
                  ...(kind === 'lines'
                    ? {
                        lines: Object.entries(quantities)
                          .filter(([, q]) => Number(q) > 0)
                          .map(([lineId, q]) => ({ lineId, quantity: Number(q) })),
                      }
                    : {}),
                },
              }),
            ).then((ok) => {
              if (!ok) return;
              setKind(null);
              setAmount('');
              setReason('');
              setQuantities({});
              notes.reload();
              done();
            });
          }}
        >
          <Field label="What to credit">
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as 'all' | 'lines' | 'amount');
              }}
            >
              <option value="all">Everything left ({ownMoney(left, invoice.currency)})</option>
              <option value="lines">Some of the items</option>
              <option value="amount">An amount</option>
            </select>
          </Field>
          {kind === 'amount' ? (
            <Field label={`Credit, tax included (${invoice.currency})`}>
              <input
                type="number"
                min="0.01"
                max={left / 100}
                step="0.01"
                required
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                }}
              />
            </Field>
          ) : null}
          {kind === 'lines'
            ? invoice.lines.map((l) => (
                <Field key={l.id} label={`How many ${l.name} to credit (of ${String(l.quantity)})`}>
                  <input
                    type="number"
                    min="0"
                    max={l.quantity}
                    step="any"
                    value={quantities[l.id] ?? ''}
                    onChange={(e) => {
                      setQuantities({ ...quantities, [l.id]: e.target.value });
                    }}
                  />
                </Field>
              ))
            : null}
          <Field label="Reason (shown to the customer)">
            <input
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </Field>
          {kind === 'amount' ? null : (
            <label className="check wide">
              <input
                type="checkbox"
                checked={restock}
                onChange={(e) => {
                  setRestock(e.target.checked);
                }}
              />
              The items came back: put them back in stock
            </label>
          )}
          <p className="muted wide">
            This does not send any money back. To refund a card payment, use Card refunds on this
            page instead. Refund other payments from your bank.
          </p>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Save credit note
            </button>
            <button
              type="button"
              onClick={() => {
                setKind(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}
