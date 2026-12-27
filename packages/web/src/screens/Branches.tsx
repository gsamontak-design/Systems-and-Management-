import { useState } from 'react';
import { call, money } from '../api.js';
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
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;
/** core's Branch. */
interface Branch {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  userIds: string[];
  archivedAt: string | null;
}
interface Loaded {
  branches: Branch[];
  people: { id: string; name: string }[];
}

/** Which place something belongs to. Shows nothing until the business has two places. */
export function BranchPick({
  kind,
  id,
  can,
  done,
}: {
  kind: 'page' | 'booking' | 'visit' | 'invoice';
  id: string;
  can: Can;
  done?: () => void;
}) {
  const all = useLoad<Loaded>(can('branches') ? 'branches' : null);
  const now = useLoad<{ branchId: string | null }>(can('branchOf') ? 'branchOf' : null, {
    kind,
    id,
  });
  const { busy, error, run } = useAction();
  const open = all.data?.branches ?? [];
  if (open.length < 2 || now.data === null) return null;
  const { branchId } = now.data;
  return (
    <div className="row">
      <Field label="Place">
        <select
          value={branchId ?? ''}
          disabled={busy || !can('setBranch')}
          onChange={(e) => {
            const to = e.target.value;
            void run(() =>
              call('setBranch', { kind, id, ...(to === '' ? {} : { branchId: to }) }),
            ).then(() => {
              now.reload();
              done?.();
            });
          }}
        >
          <option value="">No place</option>
          {open
            .filter((b) => b.archivedAt === null || b.id === branchId)
            .map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
        </select>
      </Field>
      <ErrorNote error={error} />
    </div>
  );
}

/** The places a business works from, and how each one does. */
export function Branches({ can }: { can: Can }) {
  const data = useLoad<Loaded>('branches');
  const [open, setOpen] = useState<string | null>(null);
  const close = () => {
    setOpen(null);
    data.reload();
  };
  return (
    <>
      <Header title="Your places">
        {can('saveBranch') && open === null ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setOpen('new');
            }}
          >
            Add a place
          </button>
        ) : null}
      </Header>
      <SettingsTabs current="places" can={can} />
      <p className="muted">
        For a business with more than one address, such as two salons. Bookings belong to the place
        of their booking page, visits to the place of whoever goes, and invoices to the place of
        their visit. You can change it on each of them.
      </p>
      <ErrorNote error={data.error} />
      {data.data === null ? (
        data.error === null ? (
          <Loading what="places" />
        ) : null
      ) : (
        <>
          {open === null ? null : (
            <BranchForm
              key={open}
              branch={data.data.branches.find((b) => b.id === open) ?? null}
              people={data.data.people}
              close={close}
            />
          )}
          {data.data.branches.length === 0 ? (
            <Empty>No places yet. With one address you don’t need this.</Empty>
          ) : (
            <Card title="Places">
              <ul className="plain">
                {data.data.branches.map((b) => (
                  <li key={b.id} className="row spread">
                    <span>
                      <strong>{b.name}</strong>
                      {b.address === null ? null : `, ${b.address}`}{' '}
                      {b.archivedAt === null ? null : <Badge>Closed</Badge>}
                      <br />
                      <span className="muted">
                        {b.userIds.length === 0
                          ? 'Nobody yet'
                          : data.data?.people
                              .filter((p) => b.userIds.includes(p.id))
                              .map((p) => p.name)
                              .join(', ')}
                      </span>
                    </span>
                    {can('saveBranch') ? (
                      <button
                        type="button"
                        aria-label={`Change ${b.name}`}
                        onClick={() => {
                          setOpen(b.id);
                        }}
                      >
                        Change
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {data.data.branches.length > 0 && can('branchReport') ? (
            <PlaceReport key={JSON.stringify(data.data.branches)} />
          ) : null}
        </>
      )}
    </>
  );
}

function BranchForm({
  branch,
  people,
  close,
}: {
  branch: Branch | null;
  people: Loaded['people'];
  close: () => void;
}) {
  const [name, setName] = useState(branch?.name ?? '');
  const [address, setAddress] = useState(branch?.address ?? '');
  const [phone, setPhone] = useState(branch?.phone ?? '');
  const [userIds, setUserIds] = useState(branch?.userIds ?? []);
  const [archived, setArchived] = useState(branch !== null && branch.archivedAt !== null);
  const { busy, error, run } = useAction();
  return (
    <Card title={branch === null ? 'Add a place' : `Change ${branch.name}`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('saveBranch', {
              ...(branch === null ? {} : { id: branch.id }),
              branch: { name, address, phone, userIds, archived },
            }),
          ).then((ok) => {
            if (ok) close();
          });
        }}
      >
        <Field label="Name">
          <input
            required
            maxLength={100}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="Address">
          <input
            maxLength={500}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
            }}
          />
        </Field>
        <Field label="Phone">
          <input
            maxLength={50}
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
            }}
          />
        </Field>
        <fieldset className="wide">
          <legend>Who works there</legend>
          {people.map((p) => (
            <label className="check" key={p.id}>
              <input
                type="checkbox"
                checked={userIds.includes(p.id)}
                onChange={(e) => {
                  setUserIds(
                    e.target.checked ? [...userIds, p.id] : userIds.filter((x) => x !== p.id),
                  );
                }}
              />
              {p.name}
            </label>
          ))}
        </fieldset>
        {branch === null ? null : (
          <label className="check wide">
            <input
              type="checkbox"
              checked={archived}
              onChange={(e) => {
                setArchived(e.target.checked);
              }}
            />
            This place is closed. What it did stays in the report.
          </label>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save place
          </button>
          <button type="button" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

const iso = (d: Date) =>
  `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function PlaceReport() {
  const [from, setFrom] = useState(() => iso(new Date()).slice(0, 8) + '01');
  const [until, setUntil] = useState(() => iso(new Date()));
  const { data, error } = useLoad<
    {
      branchId: string | null;
      name: string;
      bookings: number;
      visits: number;
      paid: Record<string, number>;
    }[]
  >(from === '' || until === '' ? null : 'branchReport', { from, until });
  return (
    <Card title="How each place does">
      <div className="row">
        <Field label="From">
          <input
            type="date"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
            }}
          />
        </Field>
        <Field label="Until">
          <input
            type="date"
            value={until}
            onChange={(e) => {
              setUntil(e.target.value);
            }}
          />
        </Field>
      </div>
      <ErrorNote error={error} />
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Place</th>
              <th>Paid by customers</th>
              <th>Bookings</th>
              <th>Visits done</th>
            </tr>
          </thead>
          <tbody>
            {(data ?? []).map((r) => (
              <tr key={r.branchId ?? ''}>
                <td>{r.name}</td>
                <td>
                  {Object.entries(r.paid)
                    .map(([currency, cents]) => money(cents, currency))
                    .join(', ') || '—'}
                </td>
                <td>{r.bookings}</td>
                <td>{r.visits}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
