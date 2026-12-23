import { useState } from 'react';
import { call, day, personName, type Asset, type Contact, type Page, type Ticket } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, go, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';
import { saveRecord } from '../saveRecord.js';

type Can = (op: string) => boolean;

/** Equipment (like Halo's assets): what each customer has, and the tickets about it. */
const STATUS: Record<Asset['status'], string> = {
  active: 'In use',
  in_repair: 'In repair',
  retired: 'Retired',
};
const KINDS = ['laptop', 'computer', 'phone', 'server', 'printer', 'software', 'licence', 'other'];

/** Form fields to choose a company and a person (used by projects and repeating tickets too). */
export function useCustomerFields(): FieldSpec[] {
  const companies = useLoad<Page<{ id: string; name: string }>>('companies', { limit: 500 });
  const contacts = useLoad<Page<Contact>>('contacts', { limit: 500 });
  return [
    {
      key: 'companyId',
      label: 'Company',
      type: 'select',
      options: (companies.data?.items ?? []).map((c) => ({ value: c.id, label: c.name })),
    },
    {
      key: 'contactId',
      label: 'Person',
      type: 'select',
      options: (contacts.data?.items ?? []).map((c) => ({ value: c.id, label: personName(c) })),
    },
  ];
}

/** The form, with companies and people to choose from. */
function useFields(): FieldSpec[] {
  const customer = useCustomerFields();
  return [
    { key: 'name', label: 'Name', required: true },
    {
      key: 'kind',
      label: 'Kind',
      type: 'select',
      options: KINDS.map((k) => ({ value: k, label: k })),
    },
    { key: 'serial', label: 'Serial number or code' },
    {
      key: 'status',
      label: 'Status',
      type: 'select',
      options: Object.entries(STATUS).map(([value, label]) => ({ value, label })),
    },
    ...customer,
    { key: 'purchasedOn', label: 'Bought on', type: 'date' },
    { key: 'renewsOn', label: 'Warranty or licence ends', type: 'date' },
    { key: 'notes', label: 'Notes', type: 'textarea', wide: true },
  ];
}

const owner = (a: Asset) => [a.contactName, a.companyName].filter((x) => x !== null).join(', ');

function renewBadge(a: Asset) {
  if (a.renewsOn === null || a.status === 'retired') return null;
  const days = (Date.parse(a.renewsOn) - Date.now()) / 86_400_000;
  if (days < 0) return <Badge tone="bad">Ended</Badge>;
  return days <= 30 ? <Badge tone="warn">Ends soon</Badge> : null;
}

export function Equipment({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const list = useLoad<Asset[]>('assets', {
    ...(search.trim() === '' ? {} : { search: search.trim() }),
    ...(status === '' ? {} : { status }),
  });
  const [adding, setAdding] = useState(false);
  const fields = useFields();
  return (
    <>
      <Header title="Equipment">
        <input
          type="search"
          aria-label="Search equipment"
          placeholder="Name or serial"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        <select
          aria-label="Show equipment"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="">All</option>
          {Object.entries(STATUS).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        {can('createAsset') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            Add equipment
          </button>
        ) : null}
      </Header>
      <SupportTabs current="equipment" can={can} />
      <p className="muted">
        What your customers have: computers, phones, software and licences. You are told 30 days
        before a warranty or licence ends.
      </p>
      {adding ? (
        <Card title="Add equipment">
          <SpecForm
            specs={fields}
            initial={{ kind: 'other', status: 'active' }}
            submit="Save equipment"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (asset) => {
              const a = await call<Asset>('createAsset', { asset });
              go(`/equipment/${a.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="equipment" />
      ) : list.data.length === 0 ? (
        <Empty>No equipment {search === '' && status === '' ? 'yet' : 'matches'}.</Empty>
      ) : (
        <AssetTable assets={list.data} />
      )}
    </>
  );
}

function AssetTable({ assets }: { assets: Asset[] }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Kind</th>
          <th>Serial</th>
          <th>Belongs to</th>
          <th>Status</th>
          <th>Ends</th>
        </tr>
      </thead>
      <tbody>
        {assets.map((a) => (
          <tr key={a.id}>
            <td>
              <a href={`#/equipment/${a.id}`}>{a.name}</a>
            </td>
            <td>{a.kind}</td>
            <td>{a.serial ?? '—'}</td>
            <td>{owner(a) || '—'}</td>
            <td>
              <Badge tone={a.status === 'active' ? 'good' : 'plain'}>{STATUS[a.status]}</Badge>
            </td>
            <td>
              {a.renewsOn === null ? '—' : day(a.renewsOn)} {renewBadge(a)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function EquipmentPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ asset: Asset; tickets: Ticket[] }>('asset', { id });
  const [editing, setEditing] = useState(false);
  const fields = useFields();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="equipment" />;
  const { asset: a, tickets } = data.data;
  return (
    <>
      <Header title={a.name}>
        <Badge tone={a.status === 'active' ? 'good' : 'plain'}>{STATUS[a.status]}</Badge>
        {can('createTicket') ? (
          <ActionButton
            label="Open a ticket"
            primary
            run={async () => {
              const t = await call<Ticket>('createTicket', {
                ticket: { subject: `Problem with ${a.name}`, assetId: id, channel: 'manual' },
              });
              go(`/tickets/${t.id}`);
            }}
          />
        ) : null}
        {can('updateAsset') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('deleteAsset') ? (
          <ActionButton
            label="Delete"
            run={() => call('deleteAsset', { id })}
            done={() => {
              go('/equipment');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/equipment">← All equipment</a>
      </p>
      {editing ? (
        <Card title="Edit equipment">
          <SpecForm
            specs={fields}
            initial={{
              name: a.name,
              kind: a.kind,
              serial: a.serial ?? '',
              status: a.status,
              companyId: a.companyId ?? '',
              contactId: a.contactId ?? '',
              purchasedOn: a.purchasedOn ?? '',
              renewsOn: a.renewsOn ?? '',
              notes: a.notes ?? '',
            }}
            submit="Save equipment"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (patch) => {
              const cleared = {
                serial: null,
                companyId: null,
                contactId: null,
                purchasedOn: null,
                renewsOn: null,
                notes: null,
              };
              await saveRecord('updateAsset', id, { ...cleared, ...patch }, a);
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title="Details">
          <dl className="details">
            <dt>Kind</dt>
            <dd>{a.kind}</dd>
            <dt>Serial</dt>
            <dd>{a.serial ?? '—'}</dd>
            <dt>Company</dt>
            <dd>
              {a.companyId === null ? (
                '—'
              ) : (
                <a href={`#/companies/${a.companyId}`}>{a.companyName}</a>
              )}
            </dd>
            <dt>Person</dt>
            <dd>
              {a.contactId === null ? (
                '—'
              ) : (
                <a href={`#/contacts/${a.contactId}`}>{a.contactName}</a>
              )}
            </dd>
            <dt>Bought on</dt>
            <dd>{day(a.purchasedOn)}</dd>
            <dt>Warranty or licence ends</dt>
            <dd>
              {day(a.renewsOn)} {renewBadge(a)}
            </dd>
          </dl>
          {a.notes === null ? null : <p className="pre">{a.notes}</p>}
        </Card>
      )}
      <Card title={`Tickets (${String(tickets.length)})`}>
        {tickets.length === 0 ? (
          <Empty>No tickets about this yet.</Empty>
        ) : (
          <ul className="plain">
            {tickets.map((t) => (
              <li key={t.id}>
                <a href={`#/tickets/${t.id}`}>
                  #{t.number} {t.subject}
                </a>{' '}
                <span className="muted">{t.status}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** On a ticket: which item of equipment it is about. */
export function AssetPicker({ ticket, can, done }: { ticket: Ticket; can: Can; done: () => void }) {
  const list = useLoad<Asset[]>('assets');
  const action = useAction();
  // The customer's own equipment first.
  const choices = [...(list.data ?? [])].sort(
    (a, b) => Number(b.contactId === ticket.contactId) - Number(a.contactId === ticket.contactId),
  );
  const current = choices.find((a) => a.id === ticket.assetId);
  if (!can('linkTicketAsset')) {
    return current === undefined ? null : <a href={`#/equipment/${current.id}`}>{current.name}</a>;
  }
  return (
    <>
      <select
        aria-label="Equipment"
        value={ticket.assetId ?? ''}
        disabled={action.busy}
        onChange={(e) => {
          const assetId = e.target.value;
          void action
            .run(() =>
              call('linkTicketAsset', {
                ticketId: ticket.id,
                ...(assetId === '' ? {} : { assetId }),
              }),
            )
            .then(done);
        }}
      >
        <option value="">No equipment</option>
        {choices.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.serial === null ? '' : ` (${a.serial})`}
          </option>
        ))}
      </select>
      {current === undefined ? null : <a href={`#/equipment/${current.id}`}>See equipment</a>}
      <ErrorNote error={action.error} />
    </>
  );
}

/** On a company page: the equipment it has. */
export function EquipmentCard({ companyId, can }: { companyId: string; can: Can }) {
  const list = useLoad<Asset[]>(can('assets') ? 'assets' : null, { companyId });
  if (list.data === null || list.data.length === 0) return null;
  return (
    <Card title={`Equipment (${String(list.data.length)})`}>
      <AssetTable assets={list.data} />
    </Card>
  );
}
