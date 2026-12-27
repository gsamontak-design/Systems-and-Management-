import { useState } from 'react';
import {
  boxTime,
  call,
  day,
  ownMoney,
  type Expense,
  type ExpenseList,
  type Invoice,
  type Project,
  type Supplier,
} from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, go, useAction, useLoad } from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { DistanceForm, JourneyNote, MileageCard } from './Mileage.js';
import { MoneyTabs } from './Money.js';
import { ReceiptCard, ReceiptNote } from './Receipts.js';
import { dayAfter } from './waitWords.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

/** What the business spends; billable costs can go on a customer's invoice, once. */
/** `jobId`: the visit it has, which may be longer ago than the ones to choose from. */
function useFields(jobId: string | null): FieldSpec[] {
  const company = useCustomerFields().filter((f) => f.key === 'companyId');
  const suppliers = useLoad<Supplier[]>('suppliers');
  const projects = useLoad<Project[]>('projects');
  const today = boxTime(new Date()).slice(0, 10);
  const week = useLoad<{ items: { kind: string; id: string; day: string; title: string }[] }>(
    'teamWeek',
    { from: dayAfter(today, -6) },
  );
  const visits = (week.data?.items ?? [])
    .filter((i) => i.kind === 'visit')
    .map((i) => ({ value: i.id, label: `${day(i.day)}: ${i.title}` }));
  if (jobId !== null && !visits.some((v) => v.value === jobId))
    visits.push({ value: jobId, label: 'The visit it has now' });
  const choices = (items: { id: string; name: string }[] | null) =>
    (items ?? []).map((i) => ({ value: i.id, label: i.name }));
  return [
    { key: 'amount', label: 'Amount', type: 'number', required: true },
    { key: 'currency', label: 'Currency (empty: your own)' },
    { key: 'spentOn', label: 'Paid on (empty: today)', type: 'date' },
    { key: 'category', label: 'Category', required: true, placeholder: 'Such as travel' },
    { key: 'supplierId', label: 'Supplier', type: 'select', options: choices(suppliers.data) },
    { key: 'projectId', label: 'Project', type: 'select', options: choices(projects.data) },
    ...company,
    { key: 'jobId', label: 'Visit', type: 'select', options: visits },
    { key: 'note', label: 'Note', wide: true },
    { key: 'billable', label: 'The customer pays this back', type: 'checkbox' },
  ];
}

const month = (key: string) =>
  new Date(`${key}-01T12:00:00`).toLocaleDateString(locale(), { month: 'long', year: 'numeric' });

export function Expenses({ can }: { can: Can }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const list = useLoad<ExpenseList>('expenses', {
    ...(from === '' ? {} : { from }),
    ...(to === '' ? {} : { to }),
  });
  const [editing, setEditing] = useState<Expense | 'new' | 'receipt' | 'journey' | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const action = useAction();
  const e = typeof editing === 'string' ? null : editing;
  const fields = useFields(e?.jobId ?? null);
  const totals = list.data?.totals;
  return (
    <>
      <Header title="Expenses">
        <label className="row">
          From
          <input
            type="date"
            value={from}
            onChange={(x) => {
              setFrom(x.target.value);
            }}
          />
        </label>
        <label className="row">
          To
          <input
            type="date"
            value={to}
            onChange={(x) => {
              setTo(x.target.value);
            }}
          />
        </label>
        {can('saveReceipt') ? (
          <button
            type="button"
            onClick={() => {
              setEditing('receipt');
            }}
          >
            Add from a receipt
          </button>
        ) : null}
        {can('claimMileage') ? (
          <button
            type="button"
            onClick={() => {
              setEditing('journey');
            }}
          >
            Claim a journey
          </button>
        ) : null}
        {can('createExpense') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            Add an expense
          </button>
        ) : null}
      </Header>
      <MoneyTabs current="expenses" can={can} />
      {editing === 'receipt' ? (
        <ReceiptCard
          fields={fields}
          cancel={() => {
            setEditing(null);
          }}
          saved={() => {
            setEditing(null);
            list.reload();
          }}
        />
      ) : null}
      {editing === 'journey' ? (
        <MileageCard
          can={can}
          cancel={() => {
            setEditing(null);
          }}
          saved={() => {
            setEditing(null);
            list.reload();
          }}
        />
      ) : null}
      {editing === null || editing === 'receipt' || editing === 'journey' ? null : (
        <Card title={e === null ? 'Add an expense' : 'Edit expense'}>
          {e?.mileage == null ? null : (
            <DistanceForm
              key={`distance ${e.id}`}
              expense={e}
              cancel={() => {
                setEditing(null);
              }}
              saved={() => {
                setEditing(null);
                list.reload();
              }}
            />
          )}
          <SpecForm
            key={e?.id ?? 'new'}
            specs={
              e?.mileage == null
                ? fields
                : fields.filter((f) => f.key !== 'amount' && f.key !== 'currency')
            }
            initial={
              e === null
                ? {}
                : {
                    amount: (e.amountCents / 100).toFixed(2),
                    currency: e.currency,
                    spentOn: e.spentOn,
                    category: e.category,
                    supplierId: e.supplierId ?? '',
                    projectId: e.projectId ?? '',
                    companyId: e.companyId ?? '',
                    jobId: e.jobId ?? '',
                    note: e.note ?? '',
                    billable: e.billable,
                  }
            }
            submit="Save expense"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={async (v) => {
              const cleared = {
                supplierId: null,
                projectId: null,
                companyId: null,
                jobId: null,
                note: null,
              };
              await (e === null
                ? call('createExpense', { expense: v })
                : call('updateExpense', { id: e.id, patch: { ...cleared, ...v } }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={action.error ?? list.error} />
      {picked.length === 0 ? null : (
        <p className="row">
          {picked.length} chosen
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() => {
              void action.run(async () => {
                const invoice = await call<Invoice>('billExpenses', { ids: picked });
                go(`/money/${invoice.id}`);
              });
            }}
          >
            Put on a new invoice
          </button>
        </p>
      )}
      {list.data === null ? (
        <Loading what="expenses" />
      ) : list.data.expenses.length === 0 ? (
        <Empty>No expenses {from === '' && to === '' ? 'yet' : 'in these dates'}.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th />
              <th>Paid on</th>
              <th>What</th>
              <th>For</th>
              <th>Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.expenses.map((x) => (
              <tr key={x.id}>
                <td>
                  {x.billable && x.invoiceId === null && can('billExpenses') ? (
                    <input
                      type="checkbox"
                      aria-label={`Choose ${x.category}, ${ownMoney(x.amountCents, x.currency)}`}
                      checked={picked.includes(x.id)}
                      onChange={(c) => {
                        setPicked(
                          c.target.checked ? [...picked, x.id] : picked.filter((p) => p !== x.id),
                        );
                      }}
                    />
                  ) : null}
                </td>
                <td>{day(x.spentOn)}</td>
                <td>
                  {x.category}
                  <div className="muted small">
                    {[x.supplierName, x.note].filter((s) => s !== null).join(' · ')}
                  </div>
                  <JourneyNote expense={x} />
                  <ReceiptNote expense={x} />
                </td>
                <td>
                  {x.projectId === null ? null : (
                    <a href={`#/projects/${x.projectId}`}>{x.projectName}</a>
                  )}{' '}
                  {x.companyId === null ? null : (
                    <a href={`#/companies/${x.companyId}`}>{x.companyName}</a>
                  )}
                </td>
                <td>
                  {ownMoney(x.amountCents, x.currency)}{' '}
                  {x.invoiceId !== null ? (
                    <a href={`#/money/${x.invoiceId}`}>invoice {x.invoiceNumber}</a>
                  ) : x.billable ? (
                    <Badge tone="warn">To bill</Badge>
                  ) : null}
                </td>
                <td className="row">
                  {x.invoiceId === null && can('updateExpense') ? (
                    <button
                      type="button"
                      className="small"
                      onClick={() => {
                        setEditing(x);
                      }}
                    >
                      Edit
                    </button>
                  ) : null}
                  {x.invoiceId === null && can('deleteExpense') ? (
                    <ActionButton
                      label="Delete"
                      confirm="Delete this expense?"
                      run={() => call('deleteExpense', { id: x.id })}
                      done={() => {
                        setPicked(picked.filter((p) => p !== x.id));
                        setEditing(null);
                        list.reload();
                      }}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {totals === undefined || totals.byMonth.length === 0 ? null : (
        <Card title="Totals by month">
          <SumTable
            rows={totals.byMonth.map((m) => ({ ...m, key: m.month, label: month(m.month) }))}
          />
        </Card>
      )}
      {totals === undefined || totals.byProject.length === 0 ? null : (
        <Card title="Totals by project">
          <SumTable
            rows={totals.byProject.map((p) => ({ ...p, key: p.projectId, label: p.projectName }))}
          />
        </Card>
      )}
    </>
  );
}

function SumTable({
  rows,
}: {
  rows: {
    key: string;
    label: string;
    currency: string;
    totalCents: number;
    billableCents: number;
  }[];
}) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th />
          <th>Spent</th>
          <th>Of which customers pay back</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.key} ${r.currency}`}>
            <td>{r.label}</td>
            <td>{ownMoney(r.totalCents, r.currency)}</td>
            <td>{ownMoney(r.billableCents, r.currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** On a project: what it has cost so far. */
export function ProjectExpenses({ projectId, can }: { projectId: string; can: Can }) {
  const list = useLoad<ExpenseList>(can('expenses') ? 'expenses' : null, { projectId });
  if (list.data === null || list.data.expenses.length === 0) return null;
  return (
    <Card title="Expenses">
      <ul className="plain">
        {list.data.totals.byProject.map((p) => (
          <li key={p.currency}>
            <strong>{ownMoney(p.totalCents, p.currency)}</strong> spent,{' '}
            {ownMoney(p.billableCents, p.currency)} of it for the customer to pay back
          </li>
        ))}
      </ul>
      <a href="#/expenses">All expenses</a>
    </Card>
  );
}
