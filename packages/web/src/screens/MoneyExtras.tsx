import { useState, type ReactNode } from 'react';
import { call, day, downloadFrom, ownMoney, personName, type Invoice } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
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
import { InvoicePlace } from './StockPlaces.js';
import { ContactPicker } from './Marketing.js';
import { MoneyTabs } from './Money.js';
import { PERIOD_LABELS } from './Home.js';
import { say, t, tn } from '../language.js';

type Can = (op: string) => boolean;

/**
 * Smaller parts of Money: payment stages, quote templates, statements, tax and profit, late
 * fees, repeat deals and card refunds.
 */

// ---------------------------------------------------------------- Dates

export type Period = Record<string, string>;

const two = (n: number) => String(n).padStart(2, '0');

function lastQuarter(now = new Date()): Period {
  const at = now.getFullYear() * 4 + Math.floor(now.getMonth() / 3) - 1;
  const year = Math.floor(at / 4);
  const month = (at % 4) * 3 + 1;
  const last = new Date(year, month + 2, 0).getDate();
  return {
    from: `${String(year)}-${two(month)}-01`,
    to: `${String(year)}-${two(month + 2)}-${two(last)}`,
  };
}

/** Named periods, the last quarter, or two dates of your own. */
export function RangePicker({ start, onChange }: { start: string; onChange: (p: Period) => void }) {
  const [name, setName] = useState(start);
  const [own, setOwn] = useState(lastQuarter);
  const pick = (dates: Period) => {
    setOwn(dates);
    if (dates.from !== '' && dates.to !== '' && (dates.from ?? '') <= (dates.to ?? '')) {
      onChange(dates);
    }
  };
  return (
    <div className="row">
      <select
        aria-label="Period"
        value={name}
        onChange={(e) => {
          const v = e.target.value;
          setName(v);
          if (v === 'last_quarter') onChange(lastQuarter());
          else if (v === 'own') pick(own);
          else onChange({ period: v });
        }}
      >
        {['this_month', 'last_month', 'this_quarter'].map((p) => (
          <option key={p} value={p}>
            {PERIOD_LABELS[p]}
          </option>
        ))}
        <option value="last_quarter">Last quarter</option>
        {['this_year', 'last_year', 'all_time'].map((p) => (
          <option key={p} value={p}>
            {PERIOD_LABELS[p]}
          </option>
        ))}
        <option value="own">Choose dates</option>
      </select>
      {name === 'own'
        ? (['from', 'to'] as const).map((k) => (
            <input
              key={k}
              type="date"
              aria-label={k === 'from' ? 'First day' : 'Last day'}
              value={own[k] ?? ''}
              onChange={(e) => {
                pick({ ...own, [k]: e.target.value });
              }}
            />
          ))
        : null}
    </div>
  );
}

// ---------------------------------------------------------------- Payment stages

interface Stage {
  id: string;
  name: string;
  percent: number;
  taxCents: number;
  totalCents: number;
  invoice: { id: string; number: number; status: string } | null;
}

/** Splits a quote or an order into parts that are invoiced one by one. */
export function StagesCard({
  of,
  currency,
  ready,
  can,
}: {
  of: { quoteId: string } | { orderId: string };
  currency: string;
  /** Accepted, so invoices can be made. */
  ready: boolean;
  can: Can;
}) {
  const stages = useLoad<Stage[]>('paymentStages', { of });
  const [draft, setDraft] = useState<{ name: string; percent: string }[] | null>(null);
  const { busy, error, run } = useAction();
  const list = stages.data ?? [];
  const sum = (draft ?? []).reduce((n, d) => n + Math.round(Number(d.percent) * 100), 0) / 100;
  const edit = can('savePaymentStages') && list.every((s) => s.invoice === null);
  const set = (i: number, patch: Partial<{ name: string; percent: string }>) => {
    setDraft((draft ?? []).map((d, k) => (k === i ? { ...d, ...patch } : d)));
  };
  const save = (next: { name: string; percent: number }[]) =>
    run(() => call('savePaymentStages', { of, stages: next })).then((ok) => {
      if (!ok) return;
      setDraft(null);
      stages.reload();
    });
  return (
    <Card title="Payment in stages">
      <ErrorNote error={stages.error} />
      {draft !== null ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(draft.map((d) => ({ name: d.name.trim(), percent: Number(d.percent) })));
          }}
        >
          {draft.map((d, i) => {
            const n = String(i + 1);
            return (
              <div className="row" key={i}>
                <input
                  aria-label={`Stage ${n} name`}
                  required
                  value={d.name}
                  onChange={(e) => {
                    set(i, { name: e.target.value });
                  }}
                />
                <input
                  aria-label={`Stage ${n} percent`}
                  type="number"
                  required
                  min="0.01"
                  max="100"
                  step="0.01"
                  value={d.percent}
                  onChange={(e) => {
                    set(i, { percent: e.target.value });
                  }}
                />
                <span>%</span>
                {draft.length > 2 ? (
                  <button
                    type="button"
                    className="small"
                    aria-label={`Remove stage ${n}`}
                    onClick={() => {
                      setDraft(draft.filter((_, k) => k !== i));
                    }}
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            );
          })}
          <p className={sum === 100 ? 'muted' : 'down'} role="status">
            {sum === 100 ? 'Adds up to 100%.' : `Adds up to ${String(sum)}%. It must be 100%.`}
          </p>
          <ErrorNote error={error} />
          <div className="row">
            <button
              type="button"
              onClick={() => {
                setDraft([
                  ...draft,
                  {
                    name: '',
                    percent: sum < 100 ? String(Math.round((100 - sum) * 100) / 100) : '',
                  },
                ]);
              }}
            >
              Add stage
            </button>
            <button type="submit" className="primary" disabled={busy || sum !== 100}>
              Save stages
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          {list.length === 0 ? (
            <p className="muted">
              Ask for a deposit first and the rest later. Each stage gets its own invoice, and
              together they always add up to the exact total.
            </p>
          ) : (
            <>
              <table className="table">
                <thead>
                  <tr>
                    <th>Stage</th>
                    <th>Share</th>
                    <th>Tax</th>
                    <th>Total</th>
                    <th>Invoice</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((s) => (
                    <tr key={s.id}>
                      <td>{s.name}</td>
                      <td>{s.percent}%</td>
                      <td>{ownMoney(s.taxCents, currency)}</td>
                      <td>{ownMoney(s.totalCents, currency)}</td>
                      <td>
                        {s.invoice !== null ? (
                          <>
                            <a href={`#/money/${s.invoice.id}`}>INV-{s.invoice.number}</a>{' '}
                            <Badge>{say(s.invoice.status)}</Badge>
                          </>
                        ) : ready && can('invoiceStage') ? (
                          <ActionButton
                            label={`Make invoice for ${s.name}`}
                            run={async () => {
                              const inv = await call<Invoice>('invoiceStage', { id: s.id });
                              go(`/money/${inv.id}`);
                            }}
                          />
                        ) : (
                          'Not yet'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th colSpan={3}>All stages</th>
                    <th>
                      {ownMoney(
                        list.reduce((n, s) => n + s.totalCents, 0),
                        currency,
                      )}
                    </th>
                    <th />
                  </tr>
                </tfoot>
              </table>
              <p className="muted small">
                {ready ? '' : 'You can make the invoices once the quote is accepted. '}
                Products you count leave your stock with the invoice of the last stage.
              </p>
            </>
          )}
          <ErrorNote error={error} />
          {edit && stages.data !== null ? (
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  setDraft(
                    list.length === 0
                      ? [
                          { name: 'Deposit', percent: '30' },
                          { name: 'On completion', percent: '70' },
                        ]
                      : list.map((s) => ({ name: s.name, percent: String(s.percent) })),
                  );
                }}
              >
                {list.length === 0 ? 'Split into stages' : 'Change stages'}
              </button>
              {list.length === 0 ? null : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void save([]);
                  }}
                >
                  Use one invoice instead
                </button>
              )}
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Quote templates

interface Template {
  id: string;
  name: string;
  title: string;
  lines: unknown[];
}

/** On the quotes screen: start from a template, or remove one. */
export function QuoteTemplates({ can }: { can: Can }) {
  const list = useLoad<Template[]>(can('quoteTemplates') ? 'quoteTemplates' : null);
  const [using, setUsing] = useState<Template | null>(null);
  const [contactId, setContactId] = useState('');
  const [title, setTitle] = useState('');
  const { busy, error, run } = useAction();
  if (list.data === null || list.data.length === 0) return <ErrorNote error={list.error} />;
  return (
    <Card title="Quote templates">
      <ul className="list">
        {list.data.map((t) => (
          <li key={t.id} className="row">
            <strong>{t.name}</strong>
            <span className="muted">
              {t.lines.length} {t.lines.length === 1 ? 'line' : 'lines'}
            </span>
            {can('quoteFromTemplate') ? (
              <button
                type="button"
                className="small"
                aria-label={`Use ${t.name}`}
                onClick={() => {
                  setUsing(t);
                  setTitle(t.title);
                }}
              >
                Use
              </button>
            ) : null}
            {can('deleteQuoteTemplate') ? (
              <ActionButton
                label={`Delete ${t.name}`}
                confirm={`Delete the template "${t.name}"? Quotes made from it stay.`}
                run={() => call('deleteQuoteTemplate', { id: t.id })}
                done={list.reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {using === null ? null : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const q = await call<{ id: string }>('quoteFromTemplate', {
                id: using.id,
                to: { title: title.trim(), ...(contactId === '' ? {} : { contactId }) },
              });
              go(`/quotes/${q.id}`);
            });
          }}
        >
          <div className="field">
            <span>Customer</span>
            <ContactPicker value={contactId} onChange={setContactId} label="Customer" />
          </div>
          <Field label="Title">
            <input
              required
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Start quote from {using.name}
            </button>
            <button
              type="button"
              onClick={() => {
                setUsing(null);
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

export function SaveAsTemplate({ quoteId, title }: { quoteId: string; title: string }) {
  const [state, setState] = useState<'closed' | 'open' | 'saved'>('closed');
  if (state === 'open') {
    return (
      <Card title="Save as template">
        <SpecForm
          specs={[{ key: 'name', label: 'Template name', required: true }]}
          initial={{ name: title }}
          submit="Save template"
          onSubmit={async (v) => {
            await call('saveQuoteAsTemplate', { id: quoteId, name: v.name });
            setState('saved');
          }}
          onCancel={() => {
            setState('closed');
          }}
        />
      </Card>
    );
  }
  return (
    <p>
      <button
        type="button"
        onClick={() => {
          setState('open');
        }}
      >
        Save as template
      </button>{' '}
      {state === 'saved' ? (
        <span className="good" role="status">
          Saved. Find it under Quotes.
        </span>
      ) : null}
    </p>
  );
}

// ---------------------------------------------------------------- What the customer picks

export interface PickLine {
  id: string;
  name: string;
  netCents: number;
  taxCents: number;
  optional?: boolean;
  picked?: boolean;
  choice?: string | null;
}

/** Marks a quote with choices accepted, with what the customer said they want. */
export function AcceptWithChoices({
  quoteId,
  currency,
  lines,
  done,
}: {
  quoteId: string;
  currency: string;
  lines: PickLine[];
  done: () => void;
}) {
  const [picks, setPicks] = useState(() =>
    lines.filter((l) => l.optional && l.picked).map((l) => l.id),
  );
  const groups = [...new Set(lines.flatMap((l) => (l.choice == null ? [] : [l.choice])))];
  const total = lines.reduce(
    (n, l) => n + (l.optional !== true || picks.includes(l.id) ? l.netCents + l.taxCents : 0),
    0,
  );
  const words = (l: PickLine) => `${l.name} (${ownMoney(l.netCents + l.taxCents, currency)})`;
  const extras = lines.filter((l) => l.optional && l.choice == null);
  return (
    <Card title="Did they accept another way?">
      <p className="muted">
        If the customer told you by phone or email, tick what they chose and mark it accepted.
      </p>
      {groups.map((g) => (
        <fieldset key={g}>
          <legend>{g}</legend>
          {lines
            .filter((l) => l.choice === g)
            .map((l) => (
              <label key={l.id} className="check">
                <input
                  type="radio"
                  name={`choice ${g}`}
                  checked={picks.includes(l.id)}
                  onChange={() => {
                    const others = lines.filter((x) => x.choice === g).map((x) => x.id);
                    setPicks([...picks.filter((p) => !others.includes(p)), l.id]);
                  }}
                />
                {words(l)}
              </label>
            ))}
        </fieldset>
      ))}
      {extras.length === 0 ? null : (
        <fieldset>
          <legend>Extras</legend>
          {extras.map((l) => (
            <label key={l.id} className="check">
              <input
                type="checkbox"
                checked={picks.includes(l.id)}
                onChange={(e) => {
                  setPicks(e.target.checked ? [...picks, l.id] : picks.filter((p) => p !== l.id));
                }}
              />
              {words(l)}
            </label>
          ))}
        </fieldset>
      )}
      <p>
        <strong>Total {ownMoney(total, currency)}</strong>, tax included
      </p>
      <ActionButton
        label="Mark accepted with these choices"
        run={() => call('decideQuote', { id: quoteId, decision: 'accepted', picks })}
        done={done}
      />
    </Card>
  );
}

// ---------------------------------------------------------------- Tax and profit

interface TaxAmounts {
  currency: string;
  salesCents: number;
  taxCents: number;
  creditedCents: number;
  creditedTaxCents: number;
}
interface TaxReport {
  from: string;
  to: string;
  rows: (TaxAmounts & { taxRateBp: number })[];
  totals: TaxAmounts[];
}
interface ProfitReport {
  from: string;
  to: string;
  rows: {
    productId: string;
    name: string;
    currency: string;
    quantity: number;
    salesCents: number;
    costCents: number | null;
    profitCents: number | null;
    marginPercent: number | null;
  }[];
  totals: { currency: string; salesCents: number; costCents: number; profitCents: number }[];
}

export function MoneyReports({ can }: { can: Can }) {
  const [period, setPeriod] = useState<Period>({ period: 'this_quarter' });
  const tax = useLoad<TaxReport>('taxReport', { period });
  const profit = useLoad<ProfitReport>(can('productProfit') ? 'productProfit' : null, { period });
  const cells = (r: TaxAmounts) => (
    <>
      <td>{ownMoney(r.salesCents, r.currency)}</td>
      <td>{ownMoney(r.taxCents, r.currency)}</td>
      <td>{ownMoney(r.creditedTaxCents, r.currency)}</td>
      <td>
        <strong>{ownMoney(r.taxCents - r.creditedTaxCents, r.currency)}</strong>
      </td>
    </>
  );
  return (
    <>
      <Header title="Tax and profit">
        <RangePicker start="this_quarter" onChange={setPeriod} />
      </Header>
      <MoneyTabs current="money-reports" can={can} />
      <Card
        title="Tax you charged"
        actions={
          <ActionButton
            label="Download spreadsheet"
            run={() =>
              downloadFrom(
                'taxReportCsv',
                { period },
                tax.data === null ? 'Tax.csv' : `Tax ${tax.data.from} to ${tax.data.to}.csv`,
              )
            }
          />
        }
      >
        <p className="muted">
          {tax.data === null ? '' : `${day(tax.data.from)} to ${day(tax.data.to)}. `}
          This goes by the date on each invoice and credit note, not by the day you were paid.
          Drafts and void invoices are left out. Check with your accountant which date your tax
          return uses.
        </p>
        <ErrorNote error={tax.error} />
        {tax.data === null ? (
          tax.error === null ? (
            <Loading what="the tax report" />
          ) : null
        ) : tax.data.rows.length === 0 ? (
          <Empty>No invoices or credit notes in this period.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Tax rate</th>
                <th>Currency</th>
                <th>Sales before tax</th>
                <th>Tax charged</th>
                <th>Tax credited back</th>
                <th>Tax left</th>
              </tr>
            </thead>
            <tbody>
              {tax.data.rows.map((r) => (
                <tr key={`${r.currency}${String(r.taxRateBp)}`}>
                  <td>{r.taxRateBp / 100}%</td>
                  <td>{r.currency}</td>
                  {cells(r)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              {tax.data.totals.map((r) => (
                <tr key={r.currency}>
                  <th>All rates</th>
                  <td>{r.currency}</td>
                  {cells(r)}
                </tr>
              ))}
            </tfoot>
          </table>
        )}
      </Card>
      {can('productProfit') ? (
        <Card title="Profit for each product">
          <p className="muted">
            What each product sold for before tax, less what it cost you to buy. Add the buying cost
            on the <a href="#/products">Products</a> screen. An invoice keeps the cost it had on the
            day you issued it.
          </p>
          <ErrorNote error={profit.error} />
          {profit.data === null ? null : profit.data.rows.length === 0 ? (
            <Empty>No products sold in this period.</Empty>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Sold</th>
                  <th>Sales</th>
                  <th>Cost</th>
                  <th>Profit</th>
                  <th>Margin</th>
                </tr>
              </thead>
              <tbody>
                {profit.data.rows.map((r) => (
                  <tr key={`${r.currency}${r.productId}`}>
                    <td>{r.name}</td>
                    <td>{r.quantity}</td>
                    <td>{ownMoney(r.salesCents, r.currency)}</td>
                    <td>
                      {r.costCents === null ? (
                        <span className="muted">Not known</span>
                      ) : (
                        ownMoney(r.costCents, r.currency)
                      )}
                    </td>
                    <td className={(r.profitCents ?? 0) < 0 ? 'down' : undefined}>
                      {r.profitCents === null ? '—' : ownMoney(r.profitCents, r.currency)}
                    </td>
                    <td>{r.marginPercent === null ? '—' : `${String(r.marginPercent)}%`}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {profit.data.totals.map((t) => (
                  <tr key={t.currency}>
                    <th colSpan={2}>All with a known cost</th>
                    <td>{ownMoney(t.salesCents, t.currency)}</td>
                    <td>{ownMoney(t.costCents, t.currency)}</td>
                    <td>
                      <strong>{ownMoney(t.profitCents, t.currency)}</strong>
                    </td>
                    <td />
                  </tr>
                ))}
              </tfoot>
            </table>
          )}
        </Card>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- Statements

interface Statement {
  from: string;
  to: string;
  sections: {
    currency: string;
    openingCents: number;
    rows: {
      date: string;
      what: string;
      invoiceId: string | null;
      cents: number;
      balanceCents: number;
    }[];
    closingCents: number;
    overdueCents: number;
  }[];
}

/** On a contact or company: everything owed and paid, to download or email. */
export function StatementCard({
  of,
  people,
  can,
}: {
  of: { contactId: string } | { companyId: string };
  /** Who it can be emailed to. */
  people: { id: string; firstName: string | null; lastName: string | null; email: string | null }[];
  can: Can;
}) {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState<Period>({ period: 'this_year' });
  const withEmail = people.filter((p) => p.email !== null);
  const [to, setTo] = useState('');
  const [sent, setSent] = useState(false);
  const s = useLoad<Statement>(open ? 'customerStatement' : null, { of, period });
  if (!can('customerStatement')) return null;
  const contactId = to === '' ? withEmail[0]?.id : to;
  return (
    <Card title="Statement">
      {!open ? (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setOpen(true);
            }}
          >
            Show statement
          </button>
          <span className="muted">Everything this customer owes and paid, on one page.</span>
        </div>
      ) : (
        <>
          <RangePicker
            start="this_year"
            onChange={(p) => {
              setPeriod(p);
              setSent(false);
            }}
          />
          <ErrorNote error={s.error} />
          {s.data?.sections.length === 0 ? (
            <Empty>Nothing was invoiced or paid in this period, and nothing is owed.</Empty>
          ) : null}
          {s.data?.sections.map((x) => (
            <table className="table" key={x.currency} aria-label={`Statement in ${x.currency}`}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>What</th>
                  <th>Amount</th>
                  <th>Owed</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{day(s.data?.from ?? null)}</td>
                  <td>Owed before this</td>
                  <td />
                  <td>{ownMoney(x.openingCents, x.currency)}</td>
                </tr>
                {x.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{day(r.date)}</td>
                    <td>
                      {r.invoiceId === null ? (
                        r.what
                      ) : (
                        <a href={`#/money/${r.invoiceId}`}>{r.what}</a>
                      )}
                    </td>
                    <td>{ownMoney(r.cents, x.currency)}</td>
                    <td>{ownMoney(r.balanceCents, x.currency)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th colSpan={3}>
                    {x.closingCents < 0 ? 'You owe the customer' : 'Still to pay'}
                    {x.overdueCents > 0
                      ? ` (${ownMoney(x.overdueCents, x.currency)} is overdue today)`
                      : ''}
                  </th>
                  <th>{ownMoney(Math.abs(x.closingCents), x.currency)}</th>
                </tr>
              </tfoot>
            </table>
          ))}
          <div className="row">
            <ActionButton
              label="Download statement PDF"
              run={() => downloadFrom('statementPdf', { of, period }, 'Statement.pdf')}
            />
            {!can('sendStatement') ? null : contactId === undefined ? (
              <span className="muted">Add an email address to send it.</span>
            ) : (
              <>
                {withEmail.length > 1 ? (
                  <select
                    aria-label="Send the statement to"
                    value={contactId}
                    onChange={(e) => {
                      setTo(e.target.value);
                    }}
                  >
                    {withEmail.map((p) => (
                      <option key={p.id} value={p.id}>
                        {personName(p)}
                      </option>
                    ))}
                  </select>
                ) : null}
                <ActionButton
                  label="Email statement"
                  confirm={`Email this statement to ${withEmail.find((p) => p.id === contactId)?.email ?? ''}?`}
                  run={() => call('sendStatement', { of, contactId, period })}
                  done={() => {
                    setSent(true);
                  }}
                />
              </>
            )}
            {sent ? (
              <span className="good" role="status">
                Statement sent.
              </span>
            ) : null}
          </div>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- On an invoice

/** Before issuing: which counted products would go below zero. Only a warning. */
export function ShortageNote({ invoiceId, version }: { invoiceId: string; version: string }) {
  const short = useLoad<
    { productId: string; name: string; onHand: number; needed: number; elsewhere?: number }[]
  >('stockShortages', { id: invoiceId }, [version]);
  if (short.data === null || short.data.length === 0) {
    return (
      <>
        <InvoicePlace invoiceId={invoiceId} changed={short.reload} />
        <ErrorNote error={short.error} />
      </>
    );
  }
  return (
    <>
      <InvoicePlace invoiceId={invoiceId} changed={short.reload} />
      <p className="down" role="status">
        Not enough in stock:{' '}
        {short.data
          .map(
            (s) =>
              `${s.name} (you have ${String(s.onHand)}${s.elsewhere === undefined ? '' : ` there and ${String(s.elsewhere)} in other places`}, this needs ${String(s.needed)})`,
          )
          .join(', ')}
        . You can still issue it; your stock will show below zero.
      </p>
    </>
  );
}

interface LateFee {
  id: string;
  amountCents: number;
  addedAt: string;
  charge: { id: string; number: number; status: string } | null;
}

export function LateFeesCard({ invoiceId, currency }: { invoiceId: string; currency: string }) {
  const fees = useLoad<LateFee[]>('lateFees', { id: invoiceId });
  if (fees.data === null || fees.data.length === 0) return <ErrorNote error={fees.error} />;
  return (
    <Card title="Late fees">
      <p className="muted">
        Added by your late fee rule because this invoice is overdue. To drop a fee, open its draft
        invoice and remove the line, or delete the draft. It will not come back.
      </p>
      <ul className="list">
        {fees.data.map((f) => (
          <li key={f.id}>
            {ownMoney(f.amountCents, currency)} on {day(f.addedAt)}{' '}
            {f.charge === null ? (
              <Badge>removed</Badge>
            ) : (
              <>
                on <a href={`#/money/${f.charge.id}`}>INV-{f.charge.number}</a>{' '}
                <Badge>{say(f.charge.status)}</Badge>
              </>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

interface Refund {
  id: string;
  paymentId: string;
  amountCents: number;
  status: 'sending' | 'done' | 'failed';
  reason: string | null;
  problem: string | null;
  byName: string | null;
  createdAt: string;
}
interface CardPayment {
  id: string;
  amountCents: number;
  method: string;
  reference: string | null;
  paidAt: string;
}

const REFUND_WORDS = { sending: 'not finished', done: 'sent back', failed: 'did not work' };

/** Card payments that came through Stripe, with a way to send the money back. */
export function RefundsCard({
  invoice,
  payments,
  can,
  done,
}: {
  invoice: Invoice;
  payments: CardPayment[];
  can: Can;
  done: () => void;
}) {
  const card = payments.filter((p) => p.method === 'stripe' && p.reference !== null);
  const refunds = useLoad<Refund[]>(card.length === 0 || !can('refunds') ? null : 'refunds', {
    id: invoice.id,
  });
  const [open, setOpen] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [sure, setSure] = useState(false);
  const { busy, error, run } = useAction();
  const list = refunds.data ?? [];
  const reload = () => {
    refunds.reload();
    done();
  };
  if (card.length === 0 || !can('refunds')) return null;
  const waiting = list.some((r) => r.status === 'sending');
  const amountWords = ownMoney(Math.round(Number(amount) * 100), invoice.currency);
  return (
    <Card title="Card refunds">
      <ErrorNote error={refunds.error} />
      <ul className="list" aria-label="Card payments">
        {card.map((p) => {
          const left =
            p.amountCents -
            list
              .filter((r) => r.paymentId === p.id && r.status !== 'failed')
              .reduce((n, r) => n + r.amountCents, 0);
          return (
            <li key={p.id} className="row">
              {ownMoney(p.amountCents, invoice.currency)} paid by card on {day(p.paidAt)}
              {left === p.amountCents ? '' : `, ${ownMoney(left, invoice.currency)} not refunded`}
              {left > 0 && !waiting && can('refundPayment') && refunds.data !== null ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(p.id);
                    setAmount((left / 100).toFixed(2));
                    setSure(false);
                  }}
                >
                  Refund
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {can('refundPayment') ? null : (
        <p className="muted">Only an admin or owner can send money back.</p>
      )}
      {open === null ? null : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('refundPayment', {
                id: invoice.id,
                refund: {
                  paymentId: open,
                  amount: Number(amount),
                  confirm: sure,
                  ...(reason.trim() === '' ? {} : { reason }),
                },
              }),
            ).then((ok) => {
              if (ok) setOpen(null);
              setSure(false);
              reload();
            });
          }}
        >
          <Field label={`Amount to send back (${invoice.currency})`}>
            <input
              type="number"
              min="0.01"
              step="0.01"
              required
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setSure(false);
              }}
            />
          </Field>
          <Field label="Reason (shown on the credit note)">
            <input
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </Field>
          <p className="muted wide">
            Stripe sends the money to the same card. It can take some days to arrive, and it can’t
            be undone. SAM also makes a credit note, so the invoice does not ask for it again.
          </p>
          <label className="check wide">
            <input
              type="checkbox"
              required
              checked={sure}
              onChange={(e) => {
                setSure(e.target.checked);
              }}
            />
            Yes, send {amountWords} back to the customer’s card
          </label>
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !sure}>
              Send {amountWords} back
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={error} />
      {list.length === 0 ? null : (
        <ul className="list" aria-label="Refunds">
          {list.map((r) => (
            <li key={r.id}>
              {ownMoney(r.amountCents, invoice.currency)} on {day(r.createdAt)}
              {r.byName === null ? '' : ` by ${r.byName}`}{' '}
              <Badge tone={r.status === 'done' ? 'good' : r.status === 'failed' ? 'bad' : 'warn'}>
                {say(REFUND_WORDS[r.status])}
              </Badge>{' '}
              {r.reason === null ? '' : `“${r.reason}” `}
              {r.problem === null ? null : <span className="muted">{r.problem}</span>}
              {r.status === 'sending' && can('finishRefund') ? (
                <>
                  <p className="muted">
                    SAM lost contact with Stripe and does not know yet if the money was sent. This
                    checks first, so it is never sent twice.
                  </p>
                  <ActionButton
                    label="Check and finish this refund"
                    run={() => call('finishRefund', { id: r.id })}
                    done={reload}
                  />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Late fee rule

interface Rule {
  on: boolean;
  kind: 'percent' | 'fixed';
  percent: number;
  amount: number;
  currency: string;
  graceDays: number;
  everyDays: number | null;
}

export function LateFeeRuleCard() {
  const loaded = useLoad<Rule>('lateFeeRule');
  const [draft, setDraft] = useState<
    Partial<Record<'percent' | 'amount' | 'graceDays' | 'everyDays', string>>
  >({});
  const [chosen, setChosen] = useState<{ on?: boolean; kind?: Rule['kind'] }>({});
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  if (loaded.data === null) return <ErrorNote error={loaded.error} />;
  const r = loaded.data;
  const on = chosen.on ?? r.on;
  const kind = chosen.kind ?? r.kind;
  const text = {
    percent: draft.percent ?? String(r.percent),
    amount: draft.amount ?? String(r.amount),
    graceDays: draft.graceDays ?? String(r.graceDays),
    everyDays: draft.everyDays ?? (r.everyDays === null ? '' : String(r.everyDays)),
  };
  const box = (key: keyof typeof text, label: string, max: string, step = '1'): ReactNode => (
    <Field label={label}>
      <input
        type="number"
        min="0"
        max={max}
        step={step}
        value={text[key]}
        onChange={(e) => {
          setSaved(false);
          setDraft({ ...draft, [key]: e.target.value });
        }}
      />
    </Field>
  );
  return (
    <Card title="Late fees">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('saveLateFeeRule', {
              rule: {
                on,
                kind,
                percent: Number(text.percent),
                amount: Number(text.amount),
                currency: r.currency,
                graceDays: Number(text.graceDays),
                everyDays: text.everyDays === '' ? null : Number(text.everyDays),
              },
            }),
          ).then((ok) => {
            setSaved(ok);
            if (ok) loaded.reload();
          });
        }}
      >
        <p className="muted">
          When an invoice is overdue, SAM can add a fee to a draft invoice for that customer.
          Nothing is sent until you check it, and you can remove the fee. Make sure your terms allow
          late fees before you turn this on.
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={on}
            onChange={(e) => {
              setSaved(false);
              setChosen({ ...chosen, on: e.target.checked });
            }}
          />
          Add late fees
        </label>
        {on ? (
          <>
            <Field label="Fee">
              <select
                value={kind}
                onChange={(e) => {
                  setSaved(false);
                  setChosen({ ...chosen, kind: e.target.value as Rule['kind'] });
                }}
              >
                <option value="percent">A percentage of what is still owed</option>
                <option value="fixed">A fixed amount</option>
              </select>
            </Field>
            {kind === 'percent'
              ? box('percent', 'Percent', '100', '0.01')
              : box('amount', `Amount (${r.currency})`, '1000000', '0.01')}
            {box('graceDays', 'Days to wait after the due date', '365')}
            {box('everyDays', 'Add it again every … days (empty: only once)', '365')}
          </>
        ) : null}
        <ErrorNote error={error} />
        {saved ? <p className="muted">Saved.</p> : null}
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save late fees
          </button>
        </div>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- Repeat and renewal deals

interface Renewal {
  id: string;
  dealId: string | null;
  contractId: string | null;
  name: string;
  customer: string | null;
  months: number | null;
  onDate: string | null;
  daysBefore: number | null;
  status: 'waiting' | 'planned' | 'made' | 'stopped';
  makeOn: string | null;
  madeDeal: { id: string; name: string } | null;
}

const rule = (r: Renewal) =>
  r.daysBefore !== null
    ? r.daysBefore === 0
      ? say('on the day the contract ends')
      : tn(
          r.daysBefore,
          '{0} day before the contract ends',
          '{0} days before the contract ends',
          r.daysBefore,
        )
    : r.onDate !== null
      ? t('once, on {0}', day(r.onDate))
      : tn(
          r.months ?? 1,
          '{0} month after it is won, every time',
          '{0} months after it is won, every time',
          r.months,
        );

const STATUS_WORDS = {
  waiting: 'waiting',
  planned: 'planned',
  made: 'made',
  stopped: 'stopped',
} as const;

/** On a deal or contract: makes the next deal by itself. */
export function RenewalCard({
  of,
  can,
}: {
  of: { dealId: string } | { contractId: string };
  can: Can;
}) {
  const one = useLoad<Renewal>(can('renewal') ? 'renewal' : null, { of });
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<'months' | 'date'>('months');
  const [value, setValue] = useState('12');
  const { busy, error, run } = useAction();
  if (!can('renewal')) return null;
  const isDeal = 'dealId' in of;
  const r = one.data;
  const save = (renewal: Record<string, unknown> | null) =>
    run(() => call('saveRenewal', { of, renewal })).then((ok) => {
      if (!ok) return;
      setEditing(false);
      one.reload();
    });
  return (
    <Card title={isDeal ? 'Repeat this deal' : 'Renewal deal'}>
      <ErrorNote error={one.error} />
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(
              !isDeal
                ? { daysBefore: Number(value) }
                : kind === 'date'
                  ? { onDate: value }
                  : { months: Number(value) },
            );
          }}
        >
          {isDeal ? (
            <Field label="Make the next deal">
              <select
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as 'months' | 'date');
                  setValue(e.target.value === 'months' ? '12' : '');
                }}
              >
                <option value="months">Some months after it is won, every time</option>
                <option value="date">Once, on a day you choose</option>
              </select>
            </Field>
          ) : null}
          <Field
            label={
              !isDeal ? 'Days before the contract ends' : kind === 'date' ? 'On this day' : 'Months'
            }
          >
            <input
              type={isDeal && kind === 'date' ? 'date' : 'number'}
              required
              min={isDeal && kind === 'date' ? undefined : isDeal ? '1' : '0'}
              max={isDeal && kind === 'date' ? undefined : isDeal ? '120' : '365'}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {isDeal ? 'Save repeat' : 'Save renewal'}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          {r === null ? (
            <p className="muted">
              {isDeal
                ? 'SAM can make the next deal for you after this one is won, with the same customer and amount.'
                : 'SAM can make a deal to renew this contract before it ends.'}
            </p>
          ) : r.status === 'made' && r.madeDeal !== null ? (
            <p>
              The next deal is made: <a href={`#/deals/${r.madeDeal.id}`}>{r.madeDeal.name}</a>.
            </p>
          ) : (
            <p>
              SAM makes the next deal {rule(r)}.{' '}
              {r.status === 'planned'
                ? `That is on ${day(r.makeOn)}.`
                : r.status === 'waiting'
                  ? isDeal
                    ? 'It waits until this deal is won.'
                    : 'The contract has no end date yet.'
                  : r.status === 'stopped'
                    ? 'It is stopped, because this deal was lost or put away.'
                    : ''}
            </p>
          )}
          {can('saveRenewal') &&
          !(isDeal && r?.status === 'made') &&
          (r !== null || one.error === null) ? (
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  setKind(r?.onDate == null ? 'months' : 'date');
                  setValue(String(r?.onDate ?? r?.months ?? r?.daysBefore ?? (isDeal ? 12 : 30)));
                  setEditing(true);
                }}
              >
                {r !== null ? 'Change' : isDeal ? 'Repeat this deal' : 'Plan a renewal deal'}
              </button>
              {r === null ? null : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void save(null);
                  }}
                >
                  Turn off
                </button>
              )}
            </div>
          ) : null}
        </>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

export function Renewals({ can }: { can: Can }) {
  const list = useLoad<Renewal[]>('renewals');
  return (
    <>
      <Header title="Renewals" />
      <p>
        <a href="#/deals">← All deals</a>
      </p>
      <p className="muted">
        Deals that repeat and contracts that renew. SAM makes the next deal by itself on the day
        shown. Set it up on a deal’s page, or when you edit a contract.
      </p>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="renewals" />
      ) : list.data.length === 0 ? (
        <Empty>Nothing is set to repeat or renew yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Deal or contract</th>
              <th>Customer</th>
              <th>Next deal is made</th>
              <th>Day</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((r) => (
              <tr key={r.id}>
                <td>
                  <a href={r.dealId === null ? '#/contracts' : `#/deals/${r.dealId}`}>{r.name}</a>
                </td>
                <td>{r.customer ?? '—'}</td>
                <td>{rule(r)}</td>
                <td>{day(r.makeOn)}</td>
                <td>
                  <Badge tone={r.status === 'made' ? 'good' : 'plain'}>
                    {say(STATUS_WORDS[r.status])}
                  </Badge>
                </td>
                <td>
                  {r.madeDeal !== null ? (
                    <a href={`#/deals/${r.madeDeal.id}`}>Open the next deal</a>
                  ) : r.status === 'planned' && can('makeRenewalNow') ? (
                    <ActionButton
                      label="Make it now"
                      run={() => call('makeRenewalNow', { id: r.id })}
                      done={list.reload}
                    />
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
