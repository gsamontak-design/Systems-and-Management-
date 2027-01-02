import { useState } from 'react';
import { boxTime, call, day, money, type ReadReceipt, type Supplier } from '../api.js';
import { ActionButton, SpecForm, type FormValues } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';
import { PeriodPicker } from './Home.js';
import { MoneyTabs } from './Money.js';
import { base64 } from './RecordCards.js';
import { dayAfter, hoursText } from './waitWords.js';

type Can = (op: string) => boolean;

// ---------------------------------------------------------------- Bills

interface Bill {
  id: string;
  supplierId: string | null;
  payee: string;
  amountCents: number;
  currency: string;
  dueOn: string;
  reference: string | null;
  category: string;
  note: string | null;
  repeats: 'week' | 'month' | 'year' | null;
  purchaseOrderId: string | null;
  purchaseOrderNumber: number | null;
  paidOn: string | null;
  payTo: string | null;
  account: { state: 'trusted' | 'waiting' | 'refused' } | null;
}

export function Bills({ can }: { can: Can }) {
  const all = useLoad<{ open: Bill[]; paid: Bill[] }>('bills');
  const suppliers = useLoad<Supplier[]>(can('suppliers') ? 'suppliers' : null);
  const orders = useLoad<{ id: string; number: number; supplierName: string; status: string }[]>(
    can('purchaseOrders') ? 'purchaseOrders' : null,
  );
  const [editing, setEditing] = useState<Bill | 'new' | null>(null);
  const [seen, setSeen] = useState<FormValues>({});
  const action = useAction();
  const today = boxTime(new Date()).slice(0, 10);
  const b = editing === 'new' ? null : editing;
  const close = () => {
    setEditing(null);
    setSeen({});
  };
  const read = (file: File | undefined) => {
    if (file === undefined) return;
    void action.run(async () => {
      const r = await call<ReadReceipt>('readReceipt', {
        name: file.name,
        data: await base64(file),
      });
      if (!r.readable) throw new Error('SAM could not read this. Type the bill in below.');
      setSeen({
        payee: r.shop?.value ?? '',
        supplierId: r.supplierId ?? '',
        payTo: r.account ?? '',
        amount: r.totalCents === null ? '' : (r.totalCents.value / 100).toFixed(2),
      });
    });
  };
  const due = (days: number) =>
    all.data?.open.filter((x) => x.dueOn <= dayAfter(today, days)) ?? [];
  const line = (x: Bill) => (
    <li key={x.id} className="row between">
      <span>
        <strong>{x.payee}</strong> {money(x.amountCents, x.currency)}{' '}
        {x.paidOn !== null ? null : x.dueOn < today ? (
          <Badge tone="bad">Late</Badge>
        ) : x.dueOn <= dayAfter(today, 7) ? (
          <Badge tone="warn">This week</Badge>
        ) : null}{' '}
        {x.paidOn !== null ? null : x.account?.state === 'waiting' ? (
          <a href="#/payment-shield">
            <Badge tone="bad">New bank account: call first</Badge>
          </a>
        ) : x.account?.state === 'refused' ? (
          <Badge tone="bad">Don’t pay: not their account</Badge>
        ) : null}
        <div className="muted small">
          {[
            x.paidOn === null ? `due ${day(x.dueOn)}` : `paid ${day(x.paidOn)}`,
            x.reference,
            x.purchaseOrderNumber === null
              ? null
              : `purchase order ${String(x.purchaseOrderNumber)}`,
            x.repeats === null ? null : `every ${x.repeats}`,
            x.payTo === null ? null : `into ${x.payTo}`,
            x.note,
          ]
            .filter((w) => w !== null)
            .join(' · ')}
        </div>
      </span>
      {x.paidOn !== null ? null : (
        <span className="row">
          {can('payBill') && (x.account === null || x.account.state === 'trusted') ? (
            <ActionButton
              label="Mark as paid"
              run={() => call('payBill', { id: x.id })}
              done={all.reload}
            />
          ) : null}
          {can('updateBill') ? (
            <button
              type="button"
              onClick={() => {
                setSeen({});
                setEditing(x);
              }}
            >
              Change
            </button>
          ) : null}
          {can('deleteBill') ? (
            <ActionButton
              label="Delete"
              confirm={`Delete the bill of ${x.payee}?`}
              run={() => call('deleteBill', { id: x.id })}
              done={all.reload}
            />
          ) : null}
        </span>
      )}
    </li>
  );
  return (
    <>
      <Header title="Bills to pay">
        {can('createBill') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setSeen({});
              setEditing('new');
            }}
          >
            Add a bill
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="bills" can={can} />
      <ErrorNote error={action.error ?? all.error} />
      {editing === null ? null : (
        <Card title={b === null ? 'Add a bill' : `Change the bill of ${b.payee}`}>
          {b === null && can('readReceipt') ? (
            <label className="row">
              <span>Read it from a photo or PDF</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/heic,.heic,application/pdf"
                disabled={action.busy}
                onChange={(e) => {
                  read(e.currentTarget.files?.[0]);
                }}
              />
              {action.busy ? <span role="status">Reading the bill…</span> : null}
            </label>
          ) : null}
          <SpecForm
            key={`${b?.id ?? 'new'} ${JSON.stringify(seen)}`}
            specs={[
              {
                key: 'supplierId',
                label: 'Supplier',
                type: 'select',
                options: (suppliers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
              },
              { key: 'payee', label: 'Or who else gets the money' },
              { key: 'amount', label: 'Amount', type: 'number', required: true },
              { key: 'dueOn', label: 'Due on', type: 'date', required: true },
              {
                key: 'payTo',
                label: 'Bank account on the bill',
                placeholder: 'IBAN or account number',
              },
              { key: 'reference', label: 'Their reference' },
              { key: 'category', label: 'Kind of cost', placeholder: 'Rent' },
              {
                key: 'repeats',
                label: 'Repeats (empty: once)',
                type: 'select',
                options: [
                  { value: 'week', label: 'Every week' },
                  { value: 'month', label: 'Every month' },
                  { value: 'year', label: 'Every year' },
                ],
              },
              {
                key: 'purchaseOrderId',
                label: 'For purchase order',
                type: 'select',
                options: (orders.data ?? [])
                  .filter((o) => o.status !== 'cancelled')
                  .map((o) => ({ value: o.id, label: `${String(o.number)} ${o.supplierName}` })),
              },
              { key: 'note', label: 'Note', wide: true },
            ]}
            initial={
              b === null
                ? seen
                : {
                    supplierId: b.supplierId ?? '',
                    payee: b.payee,
                    amount: (b.amountCents / 100).toFixed(2),
                    dueOn: b.dueOn,
                    payTo: b.payTo ?? '',
                    reference: b.reference ?? '',
                    category: b.category,
                    repeats: b.repeats ?? '',
                    purchaseOrderId: b.purchaseOrderId ?? '',
                    note: b.note ?? '',
                  }
            }
            submit="Save bill"
            onCancel={close}
            onSubmit={async (v) => {
              const empty = {
                supplierId: null,
                payTo: null,
                reference: null,
                repeats: null,
                purchaseOrderId: null,
                note: null,
              };
              if (b === null) await call('createBill', { bill: v });
              else await call('updateBill', { id: b.id, patch: { ...empty, ...v } });
              close();
              all.reload();
            }}
          />
        </Card>
      )}
      {all.data === null ? (
        <Loading what="bills" />
      ) : (
        <>
          <p>
            {due(7).length === 0
              ? 'Nothing is due this week.'
              : `${String(due(7).length)} due this week or late.`}{' '}
            Marking one as paid also writes down the expense.
          </p>
          {all.data.open.length === 0 ? (
            <Empty>No bills to pay.</Empty>
          ) : (
            <ul className="list" aria-label="To pay">
              {all.data.open.map(line)}
            </ul>
          )}
          {all.data.paid.length === 0 ? null : (
            <details>
              <summary>Paid bills</summary>
              <ul className="list">{all.data.paid.map(line)}</ul>
            </details>
          )}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Cash flow

interface CashLine {
  on: string;
  label: string;
  cents: number;
  path: string;
}
interface CashFlow {
  currency: string;
  setup: { balanceCents: number; limitCents: number; on: string } | null;
  usualLateDays: number;
  weeks: {
    from: string;
    to: string;
    inCents: number;
    outCents: number;
    balanceCents: number;
    lines: CashLine[];
  }[];
  lowest: { from: string; balanceCents: number } | null;
  belowLimit: boolean;
  wouldHelp: CashLine[];
}

export function CashFlowPage({ can }: { can: Can }) {
  const all = useLoad<CashFlow>('cashFlow');
  const d = all.data;
  const say = (cents: number) => money(cents, d?.currency ?? 'USD');
  return (
    <>
      <Header title="Cash flow" />
      <MoneyTabs current="cash-flow" can={can} />
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="the forecast" />
      ) : (
        <>
          <Card title="What is in the bank today">
            <SpecForm
              key={JSON.stringify(d.setup)}
              specs={[
                {
                  key: 'balance',
                  label: `Bank balance (${d.currency})`,
                  type: 'number',
                  required: true,
                },
                { key: 'limit', label: 'Warn when it would go below', type: 'number' },
              ]}
              initial={
                d.setup === null
                  ? { limit: '0' }
                  : {
                      balance: (d.setup.balanceCents / 100).toFixed(2),
                      limit: (d.setup.limitCents / 100).toFixed(2),
                    }
              }
              submit="Work it out"
              onSubmit={async (setup) => {
                await call('saveCashFlow', { setup });
                all.reload();
              }}
            />
            {d.setup === null ? null : (
              <p className="muted">
                Written down on {day(d.setup.on)}. Type it again when it changes.
              </p>
            )}
          </Card>
          {d.setup === null || d.lowest === null ? null : (
            <Card title="The next 13 weeks">
              <p>
                Lowest in the week of {day(d.lowest.from)}:{' '}
                <strong>{say(d.lowest.balanceCents)}</strong>{' '}
                {d.belowLimit ? (
                  <Badge tone="bad">Below your limit</Badge>
                ) : (
                  <Badge tone="good">Above your limit</Badge>
                )}
              </p>
              <CashBars flow={d} />
              {d.belowLimit && d.wouldHelp.length > 0 ? (
                <p>
                  Getting these paid sooner would help most:{' '}
                  {d.wouldHelp.map((l, i) => (
                    <span key={l.path}>
                      {i === 0 ? '' : ', '}
                      <a href={`#/${l.path}`}>{l.label}</a> ({say(l.cents)})
                    </span>
                  ))}
                </p>
              ) : null}
              <table className="table">
                <thead>
                  <tr>
                    <th>Week of</th>
                    <th>In</th>
                    <th>Out</th>
                    <th>In the bank after</th>
                  </tr>
                </thead>
                <tbody>
                  {d.weeks.map((w) => (
                    <tr key={w.from}>
                      <td>
                        {day(w.from)}
                        {w.lines.length === 0 ? null : (
                          <details>
                            <summary>What</summary>
                            {w.lines.map((l, i) => (
                              <div key={`${l.path} ${String(i)}`} className="small">
                                <a href={`#/${l.path}`}>{l.label}</a> {say(l.cents)}, {day(l.on)}
                              </div>
                            ))}
                          </details>
                        )}
                      </td>
                      <td>{say(w.inCents)}</td>
                      <td>{say(w.outCents)}</td>
                      <td>{say(w.balanceCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          <p className="muted">
            A guess to plan with. It counts open and repeat invoices, on average {d.usualLateDays}{' '}
            days after the due date as your customers pay now, less bills and purchase orders.
          </p>
        </>
      )}
    </>
  );
}

function CashBars({ flow }: { flow: CashFlow }) {
  const all = flow.weeks.map((w) => w.balanceCents);
  const top = Math.max(1, ...all);
  const span = top - Math.min(0, ...all);
  const percent = (n: number) => `${String((n * 100) / span)}%`;
  return (
    <div
      className="cash-bars"
      role="img"
      aria-label="Money in the bank for each week, as listed below"
    >
      {flow.weeks.map((w) => (
        <span
          key={w.from}
          className={w.balanceCents < (flow.setup?.limitCents ?? 0) ? 'low' : undefined}
          title={`${day(w.from)}: ${money(w.balanceCents, flow.currency)}`}
        >
          <i
            style={{
              top: percent(top - Math.max(0, w.balanceCents)),
              height: `max(2px, ${percent(Math.abs(w.balanceCents))})`,
            }}
          />
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- Profit of a job

interface JobProfit {
  id: string;
  name: string;
  currency: string;
  plannedCents: number | null;
  invoicedCents: number;
  timeMinutes: number;
  timeCents: number;
  partsCents: number;
  expensesCents: number;
  costCents: number;
  profitCents: number;
  overPlan: boolean;
  missing: string[];
}
const KIND_PATH: Record<string, string> = { visit: 'visits', project: 'projects', deal: 'deals' };

export function JobProfitPage({ can }: { can: Can }) {
  const [kind, setKind] = useState('visit');
  const all = useLoad<{
    jobs: JobProfit[];
    costs: { userId: string; name: string; cents: number | null }[];
  }>('jobProfits', { kind });
  const d = all.data;
  return (
    <>
      <Header title="Job profit">
        <select
          aria-label="Kind of job"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
          }}
        >
          <option value="visit">Visits</option>
          <option value="project">Projects</option>
          <option value="deal">Deals</option>
        </select>
      </Header>
      <MoneyTabs current="job-profit" can={can} />
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="profits" />
      ) : d.jobs.length === 0 ? (
        <Empty>Nothing with money or time on it in the last 90 days.</Empty>
      ) : (
        <div className="team-week">
          <table className="table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Agreed</th>
                <th>Hours</th>
                <th>Parts</th>
                <th>Expenses</th>
                <th>Profit</th>
              </tr>
            </thead>
            <tbody>
              {d.jobs.map((j) => (
                <tr key={j.id}>
                  <td>
                    <a href={`#/${KIND_PATH[kind] ?? ''}/${j.id}`}>{j.name}</a>{' '}
                    {j.overPlan ? <Badge tone="bad">Costs more than agreed</Badge> : null}
                    {j.missing.length === 0 ? null : (
                      <div className="muted small">Cost not filled in: {j.missing.join(', ')}</div>
                    )}
                  </td>
                  <td>{money(j.plannedCents, j.currency)}</td>
                  <td>
                    {money(j.timeCents, j.currency)}
                    <div className="muted small">{hoursText(j.timeMinutes)}</div>
                  </td>
                  <td>{money(j.partsCents, j.currency)}</td>
                  <td>{money(j.expensesCents, j.currency)}</td>
                  <td>
                    <strong>{money(j.profitCents, j.currency)}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d !== null && can('setHourCost') ? (
        <Card title="What an hour of each person costs you">
          <SpecForm
            key={JSON.stringify(d.costs)}
            specs={d.costs.map((c) => ({ key: c.userId, label: c.name, type: 'number' as const }))}
            initial={Object.fromEntries(
              d.costs.map((c) => [c.userId, c.cents === null ? '' : (c.cents / 100).toFixed(2)]),
            )}
            submit="Save costs"
            onSubmit={async (v) => {
              for (const c of d.costs) {
                const cost = typeof v[c.userId] === 'number' ? v[c.userId] : null;
                await call('setHourCost', { userId: c.userId, cost });
              }
              all.reload();
            }}
          />
          <p className="muted">
            Wages and what you pay on top. Only people who manage the team see this.
          </p>
        </Card>
      ) : null}
      <p className="muted">
        Before tax. What a part costs is on its product, and an expense can name the visit or
        project it was for.
      </p>
    </>
  );
}

// ---------------------------------------------------------------- Quotes

interface WinRate {
  name: string;
  won: number;
  lost: number;
  percent: number;
}
interface QuoteReport {
  currency: string;
  counts: Record<'sent' | 'opened' | 'waiting' | 'won' | 'lost' | 'expired', number>;
  wonCents: number;
  waitingCents: number;
  by: Record<'person' | 'service' | 'price', WinRate[]>;
  waiting: {
    id: string;
    title: string;
    name: string | null;
    cents: number;
    days: number;
    opened: boolean;
  }[];
}

export function QuoteReportPage({ can }: { can: Can }) {
  const [period, setPeriod] = useState('this_month');
  const all = useLoad<QuoteReport>('quoteReport', { period: { period } });
  const d = all.data;
  return (
    <>
      <Header title="Quote report">
        <PeriodPicker value={period} onChange={setPeriod} />
      </Header>
      <MoneyTabs current="quote-report" can={can} />
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="quotes" />
      ) : d.counts.sent === 0 ? (
        <Empty>No quotes were sent in this period.</Empty>
      ) : (
        <>
          <Card title="What became of them">
            <p>
              {d.counts.sent} sent, {d.counts.opened} opened, {d.counts.waiting} waiting (
              {money(d.waitingCents, d.currency)}), {d.counts.won} won (
              {money(d.wonCents, d.currency)}
              ), {d.counts.lost} lost, {d.counts.expired} ran out.
            </p>
          </Card>
          <Card title="Still waiting">
            {d.waiting.length === 0 ? (
              <p className="muted">None.</p>
            ) : (
              <ul className="list">
                {d.waiting.map((q) => (
                  <li key={q.id}>
                    <a href={`#/quotes/${q.id}`}>{q.title}</a> {money(q.cents, d.currency)}
                    <div className="muted small">
                      {q.name === null ? '' : `${q.name}, `}
                      {q.days === 0
                        ? 'sent today'
                        : `sent ${String(q.days)} ${q.days === 1 ? 'day' : 'days'} ago`}
                      {q.opened ? ', opened' : ', not opened yet'}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {can('useRecipe') || can('createWorkflow') ? (
              <p>
                <a href="#/automations">Start the ready-made “Chase quotes” automation</a> and SAM
                reminds you three days after each quote.
              </p>
            ) : null}
          </Card>
          {(
            [
              ['person', 'Won by person'],
              ['service', 'Won by product or service'],
              ['price', `Won by size of the quote (${d.currency})`],
            ] as const
          ).map(([key, title]) =>
            d.by[key].length === 0 ? null : (
              <Card title={title} key={key}>
                <table className="table">
                  <tbody>
                    {d.by[key].map((r) => (
                      <tr key={r.name}>
                        <td>{r.name}</td>
                        <td>
                          {r.won} won, {r.lost} lost
                        </td>
                        <td>
                          <strong>{r.percent}%</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            ),
          )}
        </>
      )}
    </>
  );
}
