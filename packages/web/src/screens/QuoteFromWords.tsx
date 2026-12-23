import { useState } from 'react';
import { call, ownMoney, when, type Quote } from '../api.js';
import { Card, Empty, ErrorNote, Field, go, useAction, useLoad } from '../ui.js';
import { ContactPicker } from './Marketing.js';

interface Product {
  id: string;
  name: string;
  unitPriceCents: number;
  currency: string;
}
/** As core's QuoteFromWords. */
interface Found {
  title: string;
  items: { said: string; quantity: number; product: Product | null; check: string | null }[];
}
interface Row {
  said: string;
  check: string | null;
  productId: string;
  quantity: string;
}

/** The AI reads a call note or an email; the person checks what it found and makes the draft. */
export function QuoteFromWords({ onCancel }: { onCancel: () => void }) {
  const [contactId, setContactId] = useState('');
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const texts = useLoad<{ id: string; what: string; at: string; text: string }[]>(
    contactId === '' ? null : 'quoteTexts',
    { contactId },
  );
  const products = useLoad<Product[]>('products');
  const read = useAction();
  const save = useAction();
  const set = (i: number, change: Partial<Row>) => {
    setRows((old) => old?.map((r, n) => (n === i ? { ...r, ...change } : r)) ?? null);
  };
  const lines = (rows ?? []).filter((r) => r.productId !== '');
  const leftOut = (rows?.length ?? 0) - lines.length;
  return (
    <Card title="Quote from a note or email">
      <p className="muted">
        The AI on this computer finds what the customer asked for in your own product list. It never
        sets a price. You check it, and it becomes a draft that nobody is sent.
      </p>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void read.run(async () => {
            const found = await call<Found>('quoteFromWords', { text });
            setTitle(found.title);
            setRows(
              found.items.map((i) => ({
                said: i.said,
                check: i.check,
                productId: i.product?.id ?? '',
                quantity: String(i.quantity),
              })),
            );
          });
        }}
      >
        <div className="wide field">
          <span>Customer</span>
          <ContactPicker value={contactId} onChange={setContactId} label="Customer" />
        </div>
        {contactId === '' ? null : (
          <div className="wide">
            <Field label="Call, note or email to read">
              <select
                value=""
                onChange={(e) => {
                  const one = texts.data?.find((t) => t.id === e.target.value);
                  if (one !== undefined) setText(one.text);
                }}
              >
                <option value="">
                  {texts.data?.length === 0 ? 'Nothing found, so paste the text below' : 'Choose…'}
                </option>
                {texts.data?.map((t) => (
                  <option key={t.id} value={t.id}>
                    {`${t.what}, ${when(t.at)}: ${t.text.slice(0, 60)}`}
                  </option>
                ))}
              </select>
            </Field>
            <ErrorNote error={texts.error} />
          </div>
        )}
        <div className="wide">
          <Field label="What the customer said">
            <textarea
              rows={6}
              required
              placeholder="Choose a note above, or paste the text here"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
          </Field>
        </div>
        <ErrorNote error={read.error} />
        <div className="row">
          <button type="submit" className="primary" disabled={read.busy}>
            {read.busy ? 'Reading…' : 'Find the items'}
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
      {rows === null ? null : rows.length === 0 ? (
        <Empty>Nothing to quote was found in this text.</Empty>
      ) : (
        <>
          <h3>Check what was found</h3>
          <Field label="Quote title">
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </Field>
          <div className="sideways">
            <table className="table lines">
              <thead>
                <tr>
                  <th>The customer said</th>
                  <th>Product</th>
                  <th>Quantity</th>
                  <th>Normal price</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const product = products.data?.find((p) => p.id === r.productId);
                  const n = String(i + 1);
                  return (
                    <tr key={n}>
                      <td>
                        “{r.said}”
                        {r.check === null ? null : <div className="warn small">{r.check}</div>}
                      </td>
                      <td>
                        <select
                          aria-label={`Product ${n}`}
                          value={r.productId}
                          onChange={(e) => {
                            set(i, { productId: e.target.value });
                          }}
                        >
                          <option value="">Leave out</option>
                          {products.data?.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          aria-label={`Quantity ${n}`}
                          type="number"
                          min="0"
                          step="any"
                          value={r.quantity}
                          onChange={(e) => {
                            set(i, { quantity: e.target.value });
                          }}
                        />
                      </td>
                      <td>
                        {product === undefined
                          ? 'No price'
                          : ownMoney(product.unitPriceCents, product.currency)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Prices come from your product list, or the customer’s own price list.
            {leftOut === 0
              ? ''
              : ` ${String(leftOut)} without a product ${leftOut === 1 ? 'is' : 'are'} left out of the quote.`}
          </p>
          <ErrorNote error={save.error} />
          <button
            type="button"
            className="primary"
            disabled={save.busy || lines.length === 0}
            onClick={() => {
              void save.run(async () => {
                const quote = await call<Quote>('createQuote', {
                  quote: {
                    ...(contactId === '' ? {} : { contactId }),
                    title: title.trim() === '' ? 'Quote' : title.trim(),
                    lines: lines.map((r) => ({
                      productId: r.productId,
                      quantity: Number(r.quantity),
                    })),
                  },
                });
                go(`/quotes/${quote.id}`);
              });
            }}
          >
            Make a draft quote
          </button>
        </>
      )}
    </Card>
  );
}
