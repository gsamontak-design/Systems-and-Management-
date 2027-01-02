import { BranchPick } from './Branches.js';
import { InvoicePoints } from './Rewards.js';
import { GiftCardPay, PayOnWay } from './Prepaid.js';
import { EInvoiceCard } from './EInvoice.js';
import { useState } from 'react';
import { call, day, money, ownMoney, toShown, when, type Invoice, type Quote } from '../api.js';
import { ActionButton, CopyBox, SpecForm, Tabs, type FieldSpec, type FormValues } from '../kit.js';
import { SmallPictureInput } from '../smallPicture.js';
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
import { ContactPicker } from './Marketing.js';
import { CurrencyInput } from '../currency.js';
import {
  AcceptWithChoices,
  LateFeesCard,
  QuoteTemplates,
  RefundsCard,
  SaveAsTemplate,
  ShortageNote,
  StagesCard,
} from './MoneyExtras.js';
import { QuoteFromWords } from './QuoteFromWords.js';
import { CardPayments } from './CardPayments.js';
import { CreditNotesCard, LinePrice, PdfButton, PriceListsCard } from './SalesDocs.js';
import { SignatureCard } from './Signing.js';
import { RecordFieldsCard } from './Work.js';
import { WrittenContractsCard } from './WrittenContracts.js';
import { saveRecord } from '../saveRecord.js';
import { InvoiceWays } from './WaysToPay.js';
import { OthersOn } from '../others.js';
import { WithdrawnNote } from './Withdrawals.js';
import { say } from '../language.js';

type Can = (op: string) => boolean;

export function MoneyTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'money', label: 'Invoices' },
        { path: 'quotes', label: 'Quotes', show: can('quotes') },
        { path: 'contracts-to-sign', label: 'Contracts to sign', show: can('writtenContracts') },
        { path: 'sales-orders', label: 'Sales orders', show: can('salesOrders') },
        { path: 'repeat', label: 'Repeat invoices', show: can('recurringInvoices') },
        { path: 'income', label: 'Income over time', show: can('incomeReport') },
        { path: 'products', label: 'Products', show: can('products') },
        { path: 'stock', label: 'Stock', show: can('stock') },
        { path: 'suppliers', label: 'Suppliers', show: can('suppliers') },
        { path: 'purchase-orders', label: 'Purchase orders', show: can('purchaseOrders') },
        { path: 'expenses', label: 'Expenses', show: can('expenses') },
        { path: 'bills', label: 'Bills to pay', show: can('bills') },
        { path: 'firms-with-sam', label: 'Firms with SAM', show: can('partnerWork') },
        { path: 'payment-shield', label: 'Payment shield', show: can('paymentChecks') },
        { path: 'cash-flow', label: 'Cash flow', show: can('cashFlow') },
        { path: 'job-profit', label: 'Job profit', show: can('jobProfits') },
        { path: 'quote-report', label: 'Quote report', show: can('quoteReport') },
        { path: 'prepaid', label: 'Packs and memberships', show: can('prepaid') },
        { path: 'gift-cards', label: 'Gift cards', show: can('giftCards') },
        { path: 'commission', label: 'Commission', show: can('commission') },
        { path: 'rewards', label: 'Rewards', show: can('loyalty') },
        { path: 'shops', label: 'Online shops', show: can('shops') },
        { path: 'bank-payments', label: 'Bank payments', show: can('bankFiles') },
        { path: 'accounting', label: 'Accounting files', show: can('accounting') },
        { path: 'withdrawals', label: 'Withdrawals', show: can('withdrawals') },
        { path: 'ways-to-pay', label: 'Ways to pay', show: can('payDetails') },
        { path: 'for-a-buyer', label: 'For a buyer', show: can('shareHandover') },
        { path: 'money-reports', label: 'Tax and profit', show: can('taxReport') },
      ]}
    />
  );
}

interface Line {
  id: string;
  productId: string | null;
  name: string;
  description: string | null;
  quantity: number;
  unitPriceCents: number;
  discountBp: number;
  taxRateBp: number;
  netCents: number;
  taxCents: number;
  /** On a quote: the customer decides (core's LineItem). */
  optional?: boolean;
  picked?: boolean;
  choice?: string | null;
}

interface Totals {
  currency: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  lines: Line[];
  notes: string | null;
}

interface FullInvoice extends Invoice, Totals {
  issueDate: string | null;
  dueDays: number;
  paymentLinkUrl: string | null;
  quoteId: string | null;
  sentAt: string | null;
}

interface FullQuote extends Quote, Totals {
  contactId: string | null;
  validUntil: string | null;
  sentAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  openedAt: string | null;
  approvalStatus: 'needed' | 'pending' | 'approved' | 'rejected' | null;
  approvalReason: string | null;
  approvalRequestedByName: string | null;
  approvalDecidedByName: string | null;
  approvalNote: string | null;
}

const APPROVAL_WORDS = {
  needed: 'needs approval',
  pending: 'waiting for approval',
  approved: 'approved',
  rejected: 'not approved',
} as const;

interface Product {
  id: string;
  sku: string | null;
  barcode: string | null;
  name: string;
  description: string | null;
  unitPriceCents: number;
  currency: string;
  taxRateBp: number;
  costCents: number | null;
  active: boolean;
  hasPicture: boolean;
}

interface Payment {
  id: string;
  amountCents: number;
  method: string;
  reference: string | null;
  paidAt: string;
}

interface Repeat {
  id: string;
  name: string;
  status: string;
  contactId: string;
  currency: string;
  nextDate: string | null;
  description: string;
  amountCents: number;
  autoSend: boolean;
}

/** An invoice settled only by credit notes was never paid, so don't call it that. */
const statusWord = (i: Invoice) =>
  i.overdue
    ? 'overdue'
    : i.status === 'paid' && i.paidCents === 0 && i.creditedCents > 0
      ? 'credited'
      : i.status;

const tone = (status: string, overdue = false) =>
  overdue || status === 'declined' || status === 'void' || status === 'cancelled'
    ? 'bad'
    : status === 'paid' || status === 'accepted' || status === 'active'
      ? 'good'
      : 'plain';

/** The visit an invoice was made from. */
function InvoiceVisit({ id, can }: { id: string; can: Can }) {
  const visit = useLoad<{ id: string; title: string } | null>(
    can('jobOfInvoice') ? 'jobOfInvoice' : null,
    { invoiceId: id },
  );
  return visit.data === null ? null : (
    <p>
      For the visit <a href={`#/visits/${visit.data.id}`}>{visit.data.title}</a>
    </p>
  );
}

/** Sending it by text or WhatsApp, with the link to its page. */
function TextButtons({
  op,
  id,
  can,
  done,
}: {
  op: 'textInvoice' | 'textQuote';
  id: string;
  can: Can;
  done: () => void;
}) {
  if (!can(op)) return null;
  return (
    <>
      <ActionButton label="Send by text" run={() => call(op, { id })} done={done} />
      <ActionButton
        label="Send by WhatsApp"
        run={() => call(op, { id, via: 'whatsapp' })}
        done={done}
      />
    </>
  );
}

// ---------------------------------------------------------------- Lines

export interface LineDraft {
  productId: string;
  name: string;
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  taxPercent: string;
  /** Kept as it is when a saved line is edited; undefined takes the product's. */
  description?: string | null | undefined;
  /** On a quote: part of it, an extra to add, or one package of a group. */
  pick: 'included' | 'extra' | 'package';
  group: string;
  picked: boolean;
}

export const blankLine = (): LineDraft => ({
  productId: '',
  name: '',
  quantity: '1',
  unitPrice: '',
  discountPercent: '',
  taxPercent: '',
  pick: 'included',
  group: '',
  picked: false,
});

export function toLines(drafts: LineDraft[]) {
  return drafts
    .filter((d) => d.name.trim() !== '' || d.productId !== '')
    .map((d) => ({
      ...(d.productId === '' ? {} : { productId: d.productId }),
      ...(d.name.trim() === '' ? {} : { name: d.name.trim() }),
      quantity: Number(d.quantity),
      ...(d.unitPrice === '' ? {} : { unitPrice: Number(d.unitPrice) }),
      ...(d.discountPercent === '' ? {} : { discountPercent: Number(d.discountPercent) }),
      ...(d.taxPercent === '' ? {} : { taxPercent: Number(d.taxPercent) }),
      ...(d.description === undefined ? {} : { description: d.description }),
      ...(d.pick === 'included'
        ? {}
        : {
            optional: true,
            picked: d.picked,
            ...(d.pick === 'package' ? { choice: d.group.trim() } : {}),
          }),
    }));
}

const fromLine = (l: Line): LineDraft => ({
  productId: l.productId ?? '',
  name: l.name,
  quantity: String(l.quantity),
  unitPrice: (l.unitPriceCents / 100).toFixed(2),
  discountPercent: l.discountBp === 0 ? '' : String(l.discountBp / 100),
  // A product's own tax must not come back when this line has none.
  taxPercent: l.taxRateBp === 0 && l.productId === null ? '' : String(l.taxRateBp / 100),
  description: l.description,
  pick: l.optional !== true ? 'included' : l.choice == null ? 'extra' : 'package',
  group: l.choice ?? '',
  picked: l.picked === true,
});

/** What is being sold: pick a product or type a line, with quantity, price and tax. */
export function LinesEditor({
  lines,
  contactId = '',
  currency = '',
  choices = false,
  canEmpty = false,
  onChange,
}: {
  lines: LineDraft[];
  /** Who it is for and in what currency, to show the price they get. */
  contactId?: string;
  currency?: string;
  /** A quote: each line can be left to the customer to pick. */
  choices?: boolean;
  /** The last line can go too. */
  canEmpty?: boolean;
  onChange: (lines: LineDraft[]) => void;
}) {
  const products = useLoad<Product[]>('products');
  const set = (i: number, patch: Partial<LineDraft>) => {
    onChange(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  };
  return (
    <div className="wide">
      <table className="table lines">
        <thead>
          <tr>
            <th>Product</th>
            <th>Item</th>
            <th>Qty</th>
            <th>Price each</th>
            <th>Discount %</th>
            <th>Tax %</th>
            {choices ? <th>Customer picks</th> : null}
            <th />
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => {
            const n = String(i + 1);
            return (
              <tr key={i}>
                <td>
                  <select
                    aria-label={`Line ${n} product`}
                    value={l.productId}
                    onChange={(e) => {
                      const p = products.data?.find((x) => x.id === e.target.value);
                      set(
                        i,
                        p === undefined
                          ? { productId: '' }
                          : {
                              productId: p.id,
                              name: p.name,
                              description: undefined,
                              // Empty: SAM uses this customer's price, shown beside it.
                              unitPrice: '',
                              taxPercent: p.taxRateBp === 0 ? '' : String(p.taxRateBp / 100),
                            },
                      );
                    }}
                  >
                    <option value="">Typed in</option>
                    {products.data?.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    aria-label={`Line ${n} item`}
                    value={l.name}
                    onChange={(e) => {
                      set(i, { name: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <input
                    aria-label={`Line ${n} quantity`}
                    type="number"
                    min="0.001"
                    step="any"
                    value={l.quantity}
                    onChange={(e) => {
                      set(i, { quantity: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <LinePrice
                    label={`Line ${n} price`}
                    value={l.unitPrice}
                    onChange={(unitPrice) => {
                      set(i, { unitPrice });
                    }}
                    productId={l.productId}
                    quantity={l.quantity}
                    contactId={contactId}
                    currency={currency}
                  />
                </td>
                <td>
                  <input
                    aria-label={`Line ${n} discount`}
                    type="number"
                    min="0"
                    max="100"
                    step="any"
                    value={l.discountPercent}
                    onChange={(e) => {
                      set(i, { discountPercent: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <input
                    aria-label={`Line ${n} tax`}
                    type="number"
                    min="0"
                    max="100"
                    step="any"
                    value={l.taxPercent}
                    onChange={(e) => {
                      set(i, { taxPercent: e.target.value });
                    }}
                  />
                </td>
                {choices ? (
                  <td>
                    <select
                      aria-label={`Line ${n} customer picks`}
                      value={l.pick}
                      onChange={(e) => {
                        set(i, { pick: e.target.value as LineDraft['pick'] });
                      }}
                    >
                      <option value="included">Always included</option>
                      <option value="extra">Optional extra</option>
                      <option value="package">One of a group</option>
                    </select>
                    {l.pick === 'package' ? (
                      <input
                        aria-label={`Line ${n} group`}
                        placeholder="Group, e.g. Package"
                        required
                        value={l.group}
                        onChange={(e) => {
                          set(i, { group: e.target.value });
                        }}
                      />
                    ) : null}
                    {l.pick === 'included' ? null : (
                      <label className="check small">
                        <input
                          type="checkbox"
                          aria-label={`Line ${n} ticked to begin with`}
                          checked={l.picked}
                          onChange={(e) => {
                            set(i, { picked: e.target.checked });
                          }}
                        />
                        Ticked at first
                      </label>
                    )}
                  </td>
                ) : null}
                <td>
                  {lines.length > 1 || canEmpty ? (
                    <button
                      type="button"
                      className="small"
                      aria-label={`Remove line ${n}`}
                      onClick={() => {
                        onChange(lines.filter((_, k) => k !== i));
                      }}
                    >
                      ✕
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button
        type="button"
        className="small"
        onClick={() => {
          onChange([...lines, blankLine()]);
        }}
      >
        Add line
      </button>
    </div>
  );
}

function LinesTable({ doc }: { doc: Totals }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Item</th>
          <th>Qty</th>
          <th>Price each</th>
          <th>Tax</th>
          <th>Amount</th>
        </tr>
      </thead>
      <tbody>
        {doc.lines.map((l) => (
          <tr key={l.id}>
            <td>
              {l.name}
              {l.optional !== true ? null : (
                <>
                  {' '}
                  <Badge tone={l.picked === true ? 'good' : 'plain'}>
                    {l.choice ?? 'extra'}
                    {l.picked === true ? ', chosen' : ', not chosen'}
                  </Badge>
                </>
              )}
            </td>
            <td>{l.quantity}</td>
            <td>{ownMoney(l.unitPriceCents, doc.currency)}</td>
            <td>{l.taxRateBp === 0 ? '—' : `${String(l.taxRateBp / 100)}%`}</td>
            <td>{ownMoney(l.netCents, doc.currency)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        {doc.discountCents > 0 ? (
          <tr>
            <td colSpan={4}>Discount</td>
            <td>−{ownMoney(doc.discountCents, doc.currency)}</td>
          </tr>
        ) : null}
        <tr>
          <td colSpan={4}>Tax</td>
          <td>{ownMoney(doc.taxCents, doc.currency)}</td>
        </tr>
        <tr>
          <th colSpan={4}>Total</th>
          <th>
            {ownMoney(doc.totalCents, doc.currency)}
            {toShown(doc.totalCents, doc.currency) === null
              ? null
              : ` (≈ ${money(doc.totalCents, doc.currency)})`}
          </th>
        </tr>
      </tfoot>
    </table>
  );
}

/** The form for a new or changed quote or invoice. */
function DocForm({
  kind,
  initial,
  onSave,
  onCancel,
}: {
  kind: 'quote' | 'invoice';
  initial?: {
    contactId: string;
    title: string;
    days: string;
    notes: string;
    currency: string;
    lines: LineDraft[];
  };
  onSave: (doc: Record<string, unknown>) => Promise<void>;
  onCancel: () => void;
}) {
  const [contactId, setContactId] = useState(initial?.contactId ?? '');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [days, setDays] = useState(initial?.days ?? (kind === 'quote' ? '30' : '14'));
  const [notes, setNotes] = useState(initial?.notes ?? '');
  const [currency, setCurrency] = useState('');
  const [lines, setLines] = useState<LineDraft[]>(initial?.lines ?? [blankLine()]);
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          onSave({
            ...(contactId === '' ? {} : { contactId }),
            ...(kind === 'quote' ? { title: title.trim() } : {}),
            ...(kind === 'invoice' ? { dueDays: Number(days) } : {}),
            ...(kind === 'quote' && initial === undefined ? { validDays: Number(days) } : {}),
            notes: notes.trim() === '' ? null : notes.trim(),
            ...(currency === '' ? {} : { currency }),
            lines: toLines(lines),
          }),
        );
      }}
    >
      <div className="wide">
        <div className="field">
          <span>Customer</span>
          <ContactPicker value={contactId} onChange={setContactId} label="Customer" />
        </div>
      </div>
      {kind === 'quote' ? (
        <Field label="Title">
          <input
            required
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
          />
        </Field>
      ) : null}
      <Field label="Currency">
        <CurrencyInput
          value={currency}
          onChange={setCurrency}
          placeholder={initial === undefined ? 'Home currency' : 'Unchanged'}
        />
      </Field>
      {kind === 'invoice' || initial === undefined ? (
        <Field label={kind === 'quote' ? 'Days to accept (0 = no limit)' : 'Days to pay'}>
          <input
            type="number"
            min="0"
            max="365"
            value={days}
            onChange={(e) => {
              setDays(e.target.value);
            }}
          />
        </Field>
      ) : null}
      <LinesEditor
        lines={lines}
        contactId={contactId}
        currency={currency === '' ? (initial?.currency ?? '') : currency}
        choices={kind === 'quote'}
        onChange={setLines}
      />
      <div className="wide">
        <Field label="Notes for the customer">
          <textarea
            rows={3}
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value);
            }}
          />
        </Field>
      </div>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save {kind}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Invoices

const PAGE = 200;

/** Under a long list: loads the next ones. */
function ShowMore({
  list,
  latest,
  more,
}: {
  list: unknown[];
  latest: number;
  more: (latest: number) => void;
}) {
  return list.length < latest ? null : (
    <button
      type="button"
      onClick={() => {
        more(latest + PAGE);
      }}
    >
      Show older ones
    </button>
  );
}

export function Money({ can }: { can: Can }) {
  const [status, setStatus] = useState('');
  const [latest, setLatest] = useState(PAGE);
  const invoices = useLoad<Invoice[]>('invoices', {
    latest,
    ...(status === 'overdue' ? { overdue: true } : status === '' ? {} : { status }),
  });
  const owed =
    useLoad<{ currency: string; openCents: number; overdueCents: number }[]>('receivables');
  const [adding, setAdding] = useState(false);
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
        {can('createInvoice') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New invoice
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="money" can={can} />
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
      {adding ? (
        <Card title="New invoice">
          <DocForm
            kind="invoice"
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (invoice) => {
              const inv = await call<Invoice>('createInvoice', { invoice });
              go(`/money/${inv.id}`);
            }}
          />
        </Card>
      ) : null}
      <Card title="Invoices">
        <ErrorNote error={invoices.error} />
        {invoices.data === null ? (
          invoices.error === null ? (
            <Loading what="invoices" />
          ) : null
        ) : invoices.data.length === 0 ? (
          <Empty>No invoices here.</Empty>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Customer</th>
                  <th>Total</th>
                  <th>Still owed</th>
                  <th>Due</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {invoices.data.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <a href={`#/money/${i.id}`}>INV-{i.number}</a>
                    </td>
                    <td>
                      {i.contactId === null ? '—' : <a href={`#/contacts/${i.contactId}`}>view</a>}
                    </td>
                    <td>{money(i.totalCents, i.currency)}</td>
                    <td>{money(i.balanceCents, i.currency)}</td>
                    <td>{day(i.dueDate)}</td>
                    <td>
                      <Badge tone={tone(i.status, i.overdue)}>{say(statusWord(i))}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ShowMore list={invoices.data} latest={latest} more={setLatest} />
          </div>
        )}
      </Card>
    </>
  );
}

export function InvoicePage({ id, can }: { id: string; can: Can }) {
  const one = useLoad<{ invoice: FullInvoice; payments: Payment[] }>('invoice', { id });
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (one.error !== null) return <ErrorNote error={one.error} />;
  if (one.data === null) return <Loading what="invoice" />;
  const inv = one.data.invoice;
  const label = `INV-${String(inv.number)}`;
  const reload = (text: string) => () => {
    setNote(text);
    one.reload();
  };
  return (
    <>
      <Header title={label}>
        <Badge tone={tone(inv.status, inv.overdue)}>{say(statusWord(inv))}</Badge>
      </Header>
      <OthersOn kind="invoice" id={id} writing={editing} />
      <MoneyTabs current="money" can={can} />
      <p>
        <a href="#/money">← All invoices</a>
        {inv.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${inv.contactId}`}>Customer</a>
          </>
        )}
        {inv.quoteId === null ? null : (
          <>
            {' · '}
            <a href={`#/quotes/${inv.quoteId}`}>From quote</a>
          </>
        )}
      </p>
      {note === null ? null : <p className="good">{note}</p>}
      <div className="row">
        {inv.status === 'draft' && can('updateInvoice') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {inv.status === 'draft' && can('issueInvoice') ? (
          <ActionButton
            label="Issue"
            primary
            run={() => call('issueInvoice', { id })}
            done={reload('Issued: it has a number and due date now and can no longer change.')}
          />
        ) : null}
        {(inv.status === 'draft' || inv.status === 'open') && can('sendInvoice') ? (
          <ActionButton
            label="Send by email"
            run={() => call('sendInvoice', { id })}
            done={reload('Sent to the customer.')}
          />
        ) : null}
        {(inv.status === 'draft' || inv.status === 'open') && inv.contactId !== null ? (
          <TextButtons op="textInvoice" id={id} can={can} done={reload('Sent to the customer.')} />
        ) : null}
        {inv.status === 'open' && can('sendPaymentReminder') ? (
          <ActionButton
            label="Send reminder"
            run={() => call('sendPaymentReminder', { id })}
            done={reload('Reminder sent.')}
          />
        ) : null}
        {(inv.status === 'draft' || inv.status === 'open') && can('createPaymentLink') ? (
          <ActionButton
            label="Card payment link"
            run={() => call('createPaymentLink', { id })}
            done={reload('Card payment link ready.')}
          />
        ) : null}
        {inv.status === 'open' && can('recordPayment') ? (
          <button
            type="button"
            onClick={() => {
              setPaying(true);
            }}
          >
            Record payment
          </button>
        ) : null}
        {inv.status === 'open' &&
        inv.paidCents === 0 &&
        inv.creditedCents === 0 &&
        can('voidInvoice') ? (
          <ActionButton
            label="Void"
            confirm={`Void ${label}? It stays on record but nobody owes it.`}
            run={() => call('voidInvoice', { id })}
            done={reload('Voided.')}
          />
        ) : null}
        {inv.status === 'draft' && can('deleteInvoice') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete the draft ${label}?`}
            run={() => call('deleteInvoice', { id })}
            done={() => {
              go('/money');
            }}
          />
        ) : null}
        <PdfButton op="invoicePdf" id={id} name={label} />
      </div>
      {inv.status === 'draft' && can('stockShortages') ? (
        <ShortageNote invoiceId={id} version={JSON.stringify(inv.lines)} />
      ) : null}
      <InvoicePoints
        key={JSON.stringify(inv)}
        invoiceId={id}
        can={can}
        done={reload('Points used.')}
      />
      {paying ? (
        <RecordPayment
          invoice={inv}
          onDone={() => {
            setPaying(false);
            one.reload();
          }}
        />
      ) : null}
      {editing ? (
        <Card title={`Edit ${label}`}>
          <DocForm
            kind="invoice"
            initial={{
              contactId: inv.contactId ?? '',
              title: '',
              days: String(inv.dueDays),
              notes: inv.notes ?? '',
              currency: inv.currency,
              lines: inv.lines.map(fromLine),
            }}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await saveRecord('updateInvoice', id, patch, inv);
              setEditing(false);
              one.reload();
            }}
          />
        </Card>
      ) : null}
      <div className="kpis">
        <div className="kpi">
          <span className="kpi-label">Total</span>
          <strong className="kpi-value">{money(inv.totalCents, inv.currency)}</strong>
        </div>
        <div className="kpi">
          <span className="kpi-label">Still owed</span>
          <strong className="kpi-value">{money(inv.balanceCents, inv.currency)}</strong>
        </div>
        {inv.creditedCents === 0 ? null : (
          <div className="kpi">
            <span className="kpi-label">Credited</span>
            <strong className="kpi-value">−{money(inv.creditedCents, inv.currency)}</strong>
          </div>
        )}
        <div className="kpi">
          <span className="kpi-label">Issued · due</span>
          <strong className="kpi-value">
            {day(inv.issueDate)} · {day(inv.dueDate)}
          </strong>
        </div>
      </div>
      <WithdrawnNote of={{ invoiceId: id }} can={can} />
      <PayOnWay invoiceId={id} can={can} />
      {inv.status === 'open' && can('useGiftCard') ? (
        <GiftCardPay invoiceId={id} paid={reload('Gift card used.')} />
      ) : null}
      {inv.status === 'open' && can('invoicePayWays') ? (
        <InvoiceWays key={inv.balanceCents} id={id} can={can} />
      ) : null}
      {inv.paymentLinkUrl === null ? null : (
        <CopyBox label="Card payment link" value={inv.paymentLinkUrl} />
      )}
      <Card title="What it's for">
        <LinesTable doc={inv} />
        {inv.notes === null ? null : <p className="muted">{inv.notes}</p>}
      </Card>
      <InvoiceVisit id={id} can={can} />
      <BranchPick kind="invoice" id={id} can={can} />
      <RecordFieldsCard type="invoice" id={id} can={can} />
      <Card title="Payments">
        {one.data.payments.length === 0 ? (
          <Empty>No payments yet.</Empty>
        ) : (
          <ul className="plain">
            {one.data.payments.map((p) => (
              <li key={p.id}>
                {money(p.amountCents, inv.currency)} by {p.method.replace('_', ' ')} on{' '}
                {day(p.paidAt)}
                {p.reference === null ? '' : ` (${p.reference})`}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <RefundsCard invoice={inv} payments={one.data.payments} can={can} done={one.reload} />
      {can('lateFees') ? <LateFeesCard invoiceId={id} currency={inv.currency} /> : null}
      {inv.status === 'open' || inv.status === 'paid' ? (
        <CreditNotesCard key={inv.creditedCents} invoice={inv} can={can} done={one.reload} />
      ) : null}
      {inv.status !== 'draft' && can('eInvoiceView') ? (
        <EInvoiceCard id={id} name={label} can={can} />
      ) : null}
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

// ---------------------------------------------------------------- Quotes

export function Quotes({ can }: { can: Can }) {
  const [status, setStatus] = useState('');
  const [latest, setLatest] = useState(PAGE);
  const quotes = useLoad<Quote[]>('quotes', { latest, ...(status === '' ? {} : { status }) });
  const [adding, setAdding] = useState(false);
  const [reading, setReading] = useState(false);
  return (
    <>
      <Header title="Quotes">
        <select
          aria-label="Quotes to show"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="">All quotes</option>
          <option value="draft">Drafts</option>
          <option value="sent">Waiting for an answer</option>
          <option value="accepted">Accepted</option>
          <option value="declined">Declined</option>
          <option value="expired">Expired</option>
        </select>
        {can('createQuote') && can('quoteFromWords') ? (
          <button
            type="button"
            onClick={() => {
              setReading(true);
            }}
          >
            From a note or email
          </button>
        ) : null}
        {can('createQuote') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New quote
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="quotes" can={can} />
      {adding ? (
        <Card title="New quote">
          <DocForm
            kind="quote"
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (quote) => {
              const q = await call<Quote>('createQuote', { quote });
              go(`/quotes/${q.id}`);
            }}
          />
        </Card>
      ) : null}
      {reading ? (
        <QuoteFromWords
          onCancel={() => {
            setReading(false);
          }}
        />
      ) : null}
      <QuoteTemplates can={can} />
      <ErrorNote error={quotes.error} />
      {quotes.data === null ? (
        <Loading what="quotes" />
      ) : quotes.data.length === 0 ? (
        <Empty>
          No quotes here. Write one, send it, and turn it into an invoice once accepted.
        </Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Quote</th>
                <th>Title</th>
                <th>Total</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {quotes.data.map((q) => (
                <tr key={q.id}>
                  <td>
                    <a href={`#/quotes/${q.id}`}>Q-{q.number}</a>
                  </td>
                  <td>{q.title}</td>
                  <td>{money(q.totalCents, q.currency)}</td>
                  <td>
                    <Badge tone={tone(q.status)}>{say(q.status)}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ShowMore list={quotes.data} latest={latest} more={setLatest} />
        </div>
      )}
    </>
  );
}

export function QuotePage({ id, can }: { id: string; can: Can }) {
  const one = useLoad<{ quote: FullQuote; link: string | null; orderId: string | null }>('quote', {
    id,
  });
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState('');
  if (one.error !== null) return <ErrorNote error={one.error} />;
  if (one.data === null) return <Loading what="quote" />;
  const q = one.data.quote;
  const blocked =
    q.status === 'draft' && q.approvalStatus !== null && q.approvalStatus !== 'approved';
  const label = `Q-${String(q.number)}`;
  const choices = q.lines.some((l) => l.optional === true);
  const token = one.data.link?.split('/q/')[1];
  const reload = (text: string) => () => {
    setNote(text);
    one.reload();
  };
  return (
    <>
      <Header title={`${label} ${q.title}`}>
        <OthersOn kind="quote" id={id} writing={editing} />
        <Badge tone={tone(q.status)}>{say(q.status)}</Badge>
        {q.approvalStatus === null ? null : (
          <Badge
            tone={
              q.approvalStatus === 'approved'
                ? 'good'
                : q.approvalStatus === 'rejected'
                  ? 'bad'
                  : 'plain'
            }
          >
            {APPROVAL_WORDS[q.approvalStatus]}
          </Badge>
        )}
      </Header>
      <MoneyTabs current="quotes" can={can} />
      <p>
        <a href="#/quotes">← All quotes</a>
        {q.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${q.contactId}`}>Customer</a>
          </>
        )}
      </p>
      {note === null ? null : <p className="good">{note}</p>}
      <div className="row">
        {q.status === 'draft' && can('updateQuote') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {(q.status === 'draft' || q.status === 'sent') && !blocked && can('sendQuote') ? (
          <ActionButton
            label={q.status === 'sent' ? 'Send again' : 'Send by email'}
            primary
            run={() => call('sendQuote', { id })}
            done={reload('Sent to the customer, with a link to accept it.')}
          />
        ) : null}
        {(q.status === 'draft' || q.status === 'sent') && !blocked && q.contactId !== null ? (
          <TextButtons op="textQuote" id={id} can={can} done={reload('Sent to the customer.')} />
        ) : null}
        {q.status === 'sent' && can('decideQuote') ? (
          <>
            {choices ? null : (
              <ActionButton
                label="Mark accepted"
                run={() => call('decideQuote', { id, decision: 'accepted' })}
                done={reload('Marked accepted.')}
              />
            )}
            <ActionButton
              label="Mark declined"
              run={() => call('decideQuote', { id, decision: 'declined' })}
              done={reload('Marked declined.')}
            />
          </>
        ) : null}
        {one.data.orderId !== null ? (
          <a href={`#/sales-orders/${one.data.orderId}`}>Open its order</a>
        ) : q.status === 'accepted' && can('orderFromQuote') ? (
          <ActionButton
            label="Make order"
            run={async () => {
              const order = await call<{ id: string }>('orderFromQuote', { id });
              go(`/sales-orders/${order.id}`);
            }}
          />
        ) : null}
        {q.status === 'accepted' && one.data.orderId === null && can('invoiceFromQuote') ? (
          <ActionButton
            label="Make invoice"
            primary
            run={async () => {
              const inv = await call<Invoice>('invoiceFromQuote', { id });
              go(`/money/${inv.id}`);
            }}
          />
        ) : null}
        {q.status === 'draft' && can('deleteQuote') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete the draft ${label}?`}
            run={() => call('deleteQuote', { id })}
            done={() => {
              go('/quotes');
            }}
          />
        ) : null}
        <PdfButton op="quotePdf" id={id} name={label} />
        {token === undefined ? null : (
          <a href={`/q/${token}?preview=1`} target="_blank" rel="noreferrer">
            Preview as the customer
          </a>
        )}
      </div>
      {blocked ? (
        <Card title="Approval">
          <p>
            {q.approvalStatus === 'pending'
              ? `Waiting for an admin to say yes${
                  q.approvalRequestedByName === null
                    ? ''
                    : ` (asked by ${q.approvalRequestedByName})`
                }.`
              : q.approvalStatus === 'rejected'
                ? `Not approved by ${q.approvalDecidedByName ?? 'an admin'}${
                    q.approvalNote === null ? '.' : `: “${q.approvalNote}”`
                  } Change the prices, or ask again.`
                : `An admin must approve this quote before it is sent, because ${
                    q.approvalReason ?? 'of your approval rule'
                  }.`}
          </p>
          <div className="row">
            {q.approvalStatus !== 'pending' && can('requestQuoteApproval') ? (
              <ActionButton
                label="Ask for approval"
                primary
                run={() => call('requestQuoteApproval', { id })}
                done={reload('Asked for approval. Admins see it in their notifications.')}
              />
            ) : null}
            {can('decideQuoteApproval') ? (
              <>
                <input
                  aria-label="Approval note"
                  placeholder="Note (optional)"
                  value={approvalNote}
                  onChange={(e) => {
                    setApprovalNote(e.target.value);
                  }}
                />
                <ActionButton
                  label="Approve"
                  run={() =>
                    call('decideQuoteApproval', { id, decision: 'approved', note: approvalNote })
                  }
                  done={reload('Approved. It can be sent now.')}
                />
                <ActionButton
                  label="Reject"
                  run={() =>
                    call('decideQuoteApproval', { id, decision: 'rejected', note: approvalNote })
                  }
                  done={reload('Not approved.')}
                />
              </>
            ) : null}
          </div>
        </Card>
      ) : q.approvalStatus === 'approved' && q.approvalDecidedByName !== null ? (
        <p className="muted">
          Approved by {q.approvalDecidedByName}
          {q.approvalNote === null ? '.' : `: “${q.approvalNote}”`}
        </p>
      ) : null}
      {editing ? (
        <Card title={`Edit ${label}`}>
          <DocForm
            kind="quote"
            initial={{
              contactId: q.contactId ?? '',
              title: q.title,
              days: '',
              notes: q.notes ?? '',
              currency: q.currency,
              lines: q.lines.map(fromLine),
            }}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await saveRecord('updateQuote', id, patch, q);
              setEditing(false);
              one.reload();
            }}
          />
        </Card>
      ) : null}
      <p className="muted">
        {q.validUntil === null ? 'No time limit.' : `Can be accepted until ${day(q.validUntil)}.`}
        {q.decidedBy === null ? '' : ` Answered by ${q.decidedBy}.`}
        {q.decisionNote === null ? '' : ` “${q.decisionNote}”`}
      </p>
      {one.data.link === null ? (
        q.contactId === null ? null : (
          <p className="muted">
            Add your public web address in Settings to give customers an accept link.
          </p>
        )
      ) : (
        <CopyBox label="Customer's accept link" value={one.data.link} />
      )}
      {q.sentAt === null || one.data.link === null ? null : (
        <p>
          {q.openedAt === null
            ? 'The customer has not opened it online yet.'
            : `Opened by the customer on ${when(q.openedAt)}.`}{' '}
          <span className="muted small">
            To look at it yourself, use the preview: opening the customer’s link counts as them.
          </span>
        </p>
      )}
      <Card title="What's included">
        <LinesTable doc={q} />
        {q.notes === null ? null : <p className="muted">{q.notes}</p>}
      </Card>
      <RecordFieldsCard type="quote" id={id} can={can} />
      {choices && q.status === 'sent' && can('decideQuote') ? (
        <AcceptWithChoices
          quoteId={id}
          currency={q.currency}
          lines={q.lines}
          done={reload('Marked accepted.')}
        />
      ) : null}
      {can('paymentStages') && one.data.orderId === null && q.status !== 'declined' ? (
        <StagesCard
          key={`${String(q.totalCents)}${q.status}`}
          of={{ quoteId: id }}
          currency={q.currency}
          ready={q.status === 'accepted'}
          can={can}
        />
      ) : null}
      <SignatureCard
        key={`sign ${q.status}`}
        of={{ quoteId: id }}
        open={q.status === 'draft' || q.status === 'sent'}
        blocked={
          blocked
            ? 'This quote needs approval first.'
            : q.contactId === null
              ? 'Choose a customer for this quote first.'
              : choices
                ? 'This quote has extras or packages to choose from. The customer picks those on the accept link, so it can’t be signed as one document. Take the choices out first.'
                : null
        }
        can={can}
        changed={(text) => {
          reload(text)();
        }}
      />
      <WrittenContractsCard key={`contracts ${id}`} link={{ quoteId: id }} can={can} />
      {can('saveQuoteAsTemplate') ? <SaveAsTemplate quoteId={id} title={q.title} /> : null}
    </>
  );
}

// ---------------------------------------------------------------- Products

const PRODUCT_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Name', required: true },
  { key: 'sku', label: 'Code (SKU)' },
  { key: 'barcode', label: 'Barcode (the number under the stripes)' },
  { key: 'unitPrice', label: 'Price', type: 'number', required: true },
  { key: 'cost', label: 'What it costs you to buy (only you see this)', type: 'number' },
  { key: 'taxPercent', label: 'Tax %', type: 'number' },
  { key: 'currency', label: 'Currency (e.g. GBP)' },
  { key: 'description', label: 'Description', type: 'textarea' },
];

/** A product's fields and its picture. */
function ProductForm({
  initial,
  productId,
  onSave,
  onCancel,
}: {
  initial?: FormValues;
  productId?: string;
  onSave: (values: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const saved = useLoad<{ picture: string | null }>(
    productId === undefined ? null : 'productPicture',
    { id: productId },
  );
  // Undefined until a person changes it, so saving never loses one that is still loading.
  const [picture, setPicture] = useState<string | null>();
  return (
    <SpecForm
      specs={PRODUCT_FIELDS}
      {...(initial === undefined ? {} : { initial })}
      submit="Save product"
      onCancel={onCancel}
      onSubmit={(v) => onSave({ ...v, ...(picture === undefined ? {} : { picture }) })}
    >
      <SmallPictureInput
        label="Picture, shown on quotes"
        value={picture === undefined ? (saved.data?.picture ?? null) : picture}
        onChange={setPicture}
      />
    </SpecForm>
  );
}

export function Products({ can }: { can: Can }) {
  const [retired, setRetired] = useState(false);
  const list = useLoad<Product[]>('products', { includeInactive: retired });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  return (
    <>
      <Header title="Products">
        <label className="check">
          <input
            type="checkbox"
            checked={retired}
            onChange={(e) => {
              setRetired(e.target.checked);
            }}
          />
          Show retired
        </label>
        {can('createProduct') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New product
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="products" can={can} />
      {adding ? (
        <Card title="New product">
          <ProductForm
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (product) => {
              await call('createProduct', { product });
              setAdding(false);
              list.reload();
            }}
          />
        </Card>
      ) : null}
      {editing === null ? null : (
        <Card title={`Edit ${editing.name}`}>
          <ProductForm
            key={editing.id}
            productId={editing.id}
            initial={{
              name: editing.name,
              sku: editing.sku ?? '',
              barcode: editing.barcode ?? '',
              unitPrice: (editing.unitPriceCents / 100).toFixed(2),
              cost: editing.costCents === null ? '' : (editing.costCents / 100).toFixed(2),
              taxPercent: String(editing.taxRateBp / 100),
              currency: editing.currency,
              description: editing.description ?? '',
            }}
            onCancel={() => {
              setEditing(null);
            }}
            onSave={async (patch) => {
              await call('updateProduct', {
                id: editing.id,
                patch: { cost: null, barcode: null, ...patch },
              });
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="products" />
      ) : list.data.length === 0 ? (
        <Empty>No products yet. Add what you sell so quotes and invoices fill themselves in.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Code</th>
                <th>Price</th>
                <th>Costs you</th>
                <th>Tax</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.name} {p.active ? null : <Badge>retired</Badge>}
                  </td>
                  <td>{p.sku ?? '—'}</td>
                  <td>{money(p.unitPriceCents, p.currency)}</td>
                  <td>{p.costCents === null ? '—' : money(p.costCents, p.currency)}</td>
                  <td>{p.taxRateBp === 0 ? '—' : `${String(p.taxRateBp / 100)}%`}</td>
                  <td className="row">
                    {can('updateProduct') ? (
                      <>
                        <button
                          type="button"
                          className="small"
                          aria-label={`Edit ${p.name}`}
                          onClick={() => {
                            setEditing(p);
                          }}
                        >
                          Edit
                        </button>
                        <ActionButton
                          label={p.active ? 'Retire' : 'Bring back'}
                          run={() =>
                            call('updateProduct', { id: p.id, patch: { active: !p.active } })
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
        </div>
      )}
      {can('priceLists') ? (
        <PriceListsCard products={(list.data ?? []).filter((p) => p.active)} can={can} />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- Repeat invoices

export function RepeatInvoices({ can }: { can: Can }) {
  const list = useLoad<{
    items: Repeat[];
    revenue: { currency: string; monthlyCents: number; count: number }[];
  }>('recurringInvoices');
  const [adding, setAdding] = useState(false);
  const [cardFor, setCardFor] = useState<Repeat | null>(null);
  return (
    <>
      <Header title="Repeat invoices">
        {can('createRecurringInvoice') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New repeat invoice
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="repeat" can={can} />
      <div className="kpis">
        {list.data?.revenue.map((r) => (
          <div className="kpi" key={r.currency}>
            <span className="kpi-label">Repeat income per month ({r.currency})</span>
            <strong className="kpi-value">{money(r.monthlyCents, r.currency)}</strong>
            <span className="muted">{r.count} active</span>
          </div>
        ))}
      </div>
      {adding ? (
        <Card title="New repeat invoice">
          <RepeatForm
            onCancel={() => {
              setAdding(false);
            }}
            onDone={() => {
              setAdding(false);
              list.reload();
            }}
          />
        </Card>
      ) : null}
      {cardFor === null ? null : (
        <CardPayments
          key={cardFor.id}
          repeat={cardFor}
          can={can}
          onClose={() => {
            setCardFor(null);
          }}
        />
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="repeat invoices" />
      ) : list.data.items.length === 0 ? (
        <Empty>No repeat invoices. Set one up to bill a customer every week, month or year.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Amount</th>
                <th>Next bill</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.name} · <a href={`#/contacts/${r.contactId}`}>customer</a>
                  </td>
                  <td>{r.description}</td>
                  <td>{day(r.nextDate)}</td>
                  <td>
                    <Badge tone={tone(r.status)}>{say(r.status)}</Badge>
                  </td>
                  <td className="row">
                    {can('cardPayments') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCardFor(r);
                        }}
                      >
                        Card payments
                      </button>
                    ) : null}
                    {r.status === 'active' && can('pauseRecurringInvoice') ? (
                      <ActionButton
                        label="Pause"
                        run={() => call('pauseRecurringInvoice', { id: r.id })}
                        done={list.reload}
                      />
                    ) : null}
                    {r.status === 'paused' && can('resumeRecurringInvoice') ? (
                      <ActionButton
                        label="Resume"
                        run={() => call('resumeRecurringInvoice', { id: r.id })}
                        done={list.reload}
                      />
                    ) : null}
                    {(r.status === 'active' || r.status === 'paused') &&
                    can('cancelRecurringInvoice') ? (
                      <ActionButton
                        label="Stop"
                        confirm={`Stop billing "${r.name}"? Invoices already made stay.`}
                        run={() => call('cancelRecurringInvoice', { id: r.id })}
                        done={list.reload}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function RepeatForm({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const [contactId, setContactId] = useState('');
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('month');
  const [every, setEvery] = useState('1');
  const [startDate, setStartDate] = useState('');
  const [autoSend, setAutoSend] = useState(true);
  const [lines, setLines] = useState<LineDraft[]>([blankLine()]);
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('createRecurringInvoice', {
            recurring: {
              contactId,
              ...(name.trim() === '' ? {} : { name: name.trim() }),
              unit,
              every: Number(every),
              ...(startDate === '' ? {} : { startDate }),
              autoSend,
              lines: toLines(lines),
            },
          }),
        ).then((ok) => {
          if (ok) onDone();
        });
      }}
    >
      <div className="wide">
        <div className="field">
          <span>Customer</span>
          <ContactPicker value={contactId} onChange={setContactId} label="Customer" />
        </div>
      </div>
      <Field label="Name">
        <input
          value={name}
          placeholder="Monthly flowers"
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <div className="field">
        <span>Every</span>
        <div className="row">
          <input
            aria-label="How many"
            type="number"
            min="1"
            max="52"
            value={every}
            onChange={(e) => {
              setEvery(e.target.value);
            }}
          />
          <select
            aria-label="Period"
            value={unit}
            onChange={(e) => {
              setUnit(e.target.value);
            }}
          >
            <option value="week">week(s)</option>
            <option value="month">month(s)</option>
            <option value="year">year(s)</option>
          </select>
        </div>
      </div>
      <Field label="First bill on">
        <input
          type="date"
          value={startDate}
          onChange={(e) => {
            setStartDate(e.target.value);
          }}
        />
      </Field>
      <label className="check">
        <input
          type="checkbox"
          checked={autoSend}
          onChange={(e) => {
            setAutoSend(e.target.checked);
          }}
        />
        Email each invoice as soon as it's made
      </label>
      <LinesEditor lines={lines} onChange={setLines} />
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || contactId === ''}>
          Start billing
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
