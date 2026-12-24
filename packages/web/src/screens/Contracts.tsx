import { useState } from 'react';
import { call, day, type Coverage, type ServiceContract } from '../api.js';
import { ActionButton, SpecForm, opt, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { ContractIncome, PauseCard } from './ContractPauses.js';
import { RenewalCard } from './MoneyExtras.js';
import { SupportTabs } from './Service.js';
import { hm } from './Time.js';

type Can = (op: string) => boolean;

/** Service contracts: support a customer has paid for, and how much of it is left. */
const PERIOD: Record<ServiceContract['period'], string> = {
  month: 'each month',
  quarter: 'each quarter',
  year: 'each year',
  whole: 'for the whole contract',
};
const STATUS = { upcoming: 'Not started', running: 'Running', paused: 'Paused', ended: 'Ended' };

const amount = (c: ServiceContract, n: number) =>
  c.unit === 'hours' ? hm(n) : `${String(n)} ${n === 1 ? 'ticket' : 'tickets'}`;
const customer = (c: ServiceContract) =>
  (c.covers === 'person' ? c.contactName : c.companyName) ?? 'No customer';

function useFields(): FieldSpec[] {
  const people = useCustomerFields();
  const products = useLoad<{ id: string; name: string }[]>('products');
  const repeats = useLoad<{ items: { id: string; name: string }[] }>('recurringInvoices');
  const choices = (items: { id: string; name: string }[] = []) =>
    items.map((i) => ({ value: i.id, label: i.name }));
  return [
    { key: 'name', label: 'Contract name', required: true },
    ...people,
    {
      key: 'unit',
      label: 'What is included',
      type: 'select',
      required: true,
      options: opt(['hours', 'tickets']),
    },
    { key: 'included', label: 'How many', type: 'number', required: true },
    {
      key: 'period',
      label: 'How often it starts again',
      type: 'select',
      required: true,
      options: Object.entries(PERIOD).map(([value, label]) => ({ value, label })),
    },
    { key: 'startsOn', label: 'Contract starts', type: 'date' },
    { key: 'endsOn', label: 'Contract ends (empty: no end)', type: 'date' },
    {
      key: 'recurringInvoiceId',
      label: 'Paid with repeat invoice',
      type: 'select',
      options: choices(repeats.data?.items),
    },
    { key: 'monthly', label: 'Or: what it brings in each month', type: 'number' },
    { key: 'monthlyCurrency', label: 'In which currency (empty: your own)' },
    { key: 'productId', label: 'Product', type: 'select', options: choices(products.data ?? []) },
    { key: 'notes', label: 'Notes', type: 'textarea', wide: true },
  ];
}

/** What an emptied field is saved as when editing. */
const CLEARED = {
  companyId: null,
  contactId: null,
  endsOn: null,
  recurringInvoiceId: null,
  monthly: null,
  productId: null,
  notes: null,
};

function Badges({ contract: c }: { contract: ServiceContract }) {
  return (
    <>
      <Badge tone={c.status === 'running' ? 'good' : c.status === 'paused' ? 'warn' : 'plain'}>
        {STATUS[c.status]}
      </Badge>
      {c.nearlyUsed ? (
        <Badge tone={c.current?.left === 0 ? 'bad' : 'warn'}>
          {c.current?.left === 0 ? 'Used up' : 'Nearly used up'}
        </Badge>
      ) : null}
      {c.endingSoon ? <Badge tone="warn">Ends soon</Badge> : null}
    </>
  );
}

const left = (c: ServiceContract) =>
  c.current === null
    ? '—'
    : `${amount(c, c.current.left)} left of ${amount(c, c.included)}${
        c.current.end === null ? '' : ` until ${day(c.current.end)}`
      }`;

export function Contracts({ can }: { can: Can }) {
  const list = useLoad<ServiceContract[]>('contracts');
  const [editing, setEditing] = useState<ServiceContract | 'new' | null>(null);
  const fields = useFields();
  const c = editing === 'new' ? null : editing;
  return (
    <>
      <Header title="Service contracts">
        {can('createContract') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New contract
          </button>
        ) : null}
      </Header>
      <SupportTabs current="contracts" can={can} />
      <p className="muted">
        Support your customers have already paid for. Their tickets and logged time count against
        it, and time it covers is not billed again. You are told when one is nearly used up, and 30
        days before it ends.
      </p>
      {editing === null ? null : (
        <Card title={c === null ? 'New contract' : `Edit ${c.name}`}>
          <p className="muted small">
            Choose a person to cover only them, or just a company to cover everyone there.
          </p>
          <SpecForm
            key={c?.id ?? 'new'}
            specs={fields}
            initial={
              c === null
                ? { unit: 'hours', period: 'month' }
                : {
                    name: c.name,
                    companyId: c.companyId ?? '',
                    contactId: c.contactId ?? '',
                    unit: c.unit,
                    included: String(c.unit === 'hours' ? c.included / 60 : c.included),
                    period: c.period,
                    startsOn: c.startsOn,
                    endsOn: c.endsOn ?? '',
                    recurringInvoiceId: c.recurringInvoiceId ?? '',
                    monthly: c.monthlyCents === null ? '' : String(c.monthlyCents / 100),
                    monthlyCurrency: c.monthlyCurrency ?? '',
                    productId: c.productId ?? '',
                    notes: c.notes ?? '',
                  }
            }
            submit="Save contract"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={async (v) => {
              await (c === null
                ? call('createContract', { contract: v })
                : call('updateContract', { id: c.id, patch: { ...CLEARED, ...v } }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      {c === null ? null : <RenewalCard key={c.id} of={{ contractId: c.id }} can={can} />}
      {c === null ? null : (
        <PauseCard key={`pause ${c.id}`} contract={c} can={can} changed={list.reload} />
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="contracts" />
      ) : list.data.length === 0 ? (
        <Empty>No service contracts yet.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Contract</th>
                <th>Customer</th>
                <th>Included</th>
                <th>Left now</th>
                <th>Ends</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.map((x) => (
                <tr key={x.id}>
                  <td>
                    {x.name}
                    {x.productName === null && x.recurringInvoiceName === null ? null : (
                      <div className="muted small">
                        {[x.productName, x.recurringInvoiceName]
                          .filter((n) => n !== null)
                          .join(', ')}
                      </div>
                    )}
                  </td>
                  <td>
                    {x.covers === 'person' && x.contactId !== null ? (
                      <a href={`#/contacts/${x.contactId}`}>{customer(x)}</a>
                    ) : x.companyId !== null ? (
                      <a href={`#/companies/${x.companyId}`}>{customer(x)}</a>
                    ) : (
                      customer(x)
                    )}
                  </td>
                  <td>
                    {amount(x, x.included)} {PERIOD[x.period]}
                  </td>
                  <td>{left(x)}</td>
                  <td>{x.endsOn === null ? 'No end' : day(x.endsOn)}</td>
                  <td>
                    <Badges contract={x} />
                  </td>
                  <td className="row">
                    {can('updateContract') ? (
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
                    ) : null}
                    {can('deleteContract') ? (
                      <ActionButton
                        label="Delete"
                        confirm={`Delete ${x.name}? Time it paid for that is not on an invoice yet can be billed again.`}
                        run={() => call('deleteContract', { id: x.id })}
                        done={() => {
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
        </div>
      )}
      {can('incomeReport') ? (
        <p>
          <a href="#/income">See what they bring in over time, and who is behind each change</a>
        </p>
      ) : null}
      {can('contractIncome') ? <ContractIncome key={JSON.stringify(list.data)} /> : null}
    </>
  );
}

/** On a company or contact page: its contracts and what is left. */
export function ContractsCard({
  link,
  can,
}: {
  link: { contactId: string } | { companyId: string };
  can: Can;
}) {
  const list = useLoad<ServiceContract[]>(can('contracts') ? 'contracts' : null, { ...link });
  if (list.data === null || list.data.length === 0) return null;
  return (
    <Card title={`Service contracts (${String(list.data.length)})`}>
      <ul className="plain">
        {list.data.map((c) => (
          <li key={c.id}>
            <a href="#/contracts">{c.name}</a> <span className="muted">{left(c)}</span>{' '}
            <Badges contract={c} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** On a ticket: whether the customer has already paid for this work. */
export function CoverageNote({ coverage: { state, contract: c } }: { coverage: Coverage }) {
  if (c === null) return <p className="muted">No service contract for this customer.</p>;
  const link = <a href="#/contracts">{c.name}</a>;
  return (
    <p>
      {state === 'covered' ? (
        <>
          <Badge tone="good">Covered</Badge> {link} <span className="muted">{left(c)}</span>
        </>
      ) : state === 'used_up' ? (
        <>
          <Badge tone="warn">Not covered</Badge> {link} is used up for now, so this work can be
          billed.
        </>
      ) : (
        <>
          <Badge tone="bad">Not covered</Badge> {link} ended on {day(c.endsOn)}.
        </>
      )}
    </p>
  );
}
