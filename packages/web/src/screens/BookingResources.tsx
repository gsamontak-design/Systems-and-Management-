import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface Resource {
  id: string;
  name: string;
  quantity: number;
  pages: string[];
}
interface Use {
  resourceId: string;
  amount: number;
  per: 'time' | 'person';
}

function ResourceForm({ initial, onDone }: { initial?: Resource; onDone: () => void }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [quantity, setQuantity] = useState(String(initial?.quantity ?? 1));
  const { busy, error, run } = useAction();
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await call('saveBookingResource', {
            ...(initial === undefined ? {} : { id: initial.id }),
            resource: { name, quantity: Number(quantity) },
          });
          if (initial === undefined) {
            setName('');
            setQuantity('1');
          }
          onDone();
        });
      }}
    >
      <Field label={initial === undefined ? 'New room or equipment' : 'Name'}>
        <input
          value={name}
          required
          maxLength={100}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label={initial === undefined ? 'How many you have' : 'How many (0 while out of use)'}>
        <input
          type="number"
          min={0}
          max={1000}
          required
          value={quantity}
          onChange={(e) => {
            setQuantity(e.target.value);
          }}
        />
      </Field>
      <button type="submit" disabled={busy}>
        {initial === undefined ? 'Add to the list' : 'Save'}
      </button>
      <ErrorNote error={error} />
    </form>
  );
}

function Uses({
  pageId,
  resources,
  initial,
  onSaved,
}: {
  pageId: string;
  resources: Resource[];
  initial: Use[];
  onSaved: () => void;
}) {
  const [uses, setUses] = useState(initial);
  const { busy, error, run } = useAction();
  const change = (id: string, patch: Partial<Use>) => {
    setUses(uses.map((u) => (u.resourceId === id ? { ...u, ...patch } : u)));
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await call('setPageResources', {
            pageId,
            uses: uses.map(({ resourceId, amount, per }) => ({ resourceId, amount, per })),
          });
          onSaved();
        });
      }}
    >
      {resources.map((r) => {
        const use = uses.find((u) => u.resourceId === r.id);
        return (
          <div className="row" key={r.id}>
            <label className="check">
              <input
                type="checkbox"
                checked={use !== undefined}
                onChange={(e) => {
                  setUses(
                    e.target.checked
                      ? [...uses, { resourceId: r.id, amount: 1, per: 'time' }]
                      : uses.filter((u) => u.resourceId !== r.id),
                  );
                }}
              />
              {r.name}{' '}
              <span className="muted">
                {r.quantity === 0 ? '(out of use)' : `(you have ${String(r.quantity)})`}
              </span>
            </label>
            {use === undefined ? null : (
              <>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  required
                  aria-label={`How many of ${r.name}`}
                  value={use.amount}
                  onChange={(e) => {
                    change(r.id, { amount: Number(e.target.value) });
                  }}
                />
                <select
                  aria-label={`How ${r.name} is used`}
                  value={use.per}
                  onChange={(e) => {
                    change(r.id, { per: e.target.value as Use['per'] });
                  }}
                >
                  <option value="time">for everybody together</option>
                  <option value="person">for each booking</option>
                </select>
              </>
            )}
          </div>
        );
      })}
      <ErrorNote error={error} />
      <p>
        <button type="submit" className="primary" disabled={busy}>
          Save rooms and equipment
        </button>
      </p>
    </form>
  );
}

/** On a booking page: which rooms and equipment its bookings take. */
export function BookingResourcesCard({
  pageId,
  can,
  onChanged,
}: {
  pageId: string;
  can: Can;
  onChanged: () => void;
}) {
  const data = useLoad<{ resources: Resource[]; uses: Use[] }>('bookingResources', { pageId });
  const [saved, setSaved] = useState(false);
  const { resources, uses } = data.data ?? { resources: [], uses: [] };
  const reload = () => {
    data.reload();
    onChanged();
  };
  const named = uses.map((u) => {
    const name = resources.find((r) => r.id === u.resourceId)?.name ?? '';
    return `${u.amount === 1 ? '' : `${String(u.amount)} × `}${name}${u.per === 'person' ? ' for each booking' : ''}`;
  });
  return (
    <Card title="Rooms and equipment">
      <p className="muted">
        Without any, a booking keeps the whole business busy. Pages that say what they use can be
        booked at the same time, until a room is taken, the equipment has run out or they need the
        same person.
      </p>
      <ErrorNote error={data.error} />
      {data.data === null ? (
        <Loading what="rooms and equipment" />
      ) : (
        <>
          <p>
            {named.length === 0 ? 'This page uses none.' : `This page uses ${named.join(', ')}.`}
          </p>
          {can('setPageResources') && resources.length > 0 ? (
            <Uses
              // Starts again when the list or what is saved changes.
              key={JSON.stringify([resources.map((r) => r.id), uses])}
              pageId={pageId}
              resources={resources}
              initial={uses}
              onSaved={() => {
                setSaved(true);
                reload();
              }}
            />
          ) : null}
          {saved ? <p role="status">Saved.</p> : null}
          {can('saveBookingResource') ? <ResourceForm onDone={reload} /> : null}
          {can('saveBookingResource') && resources.length > 0 ? (
            <details>
              <summary>Change the list</summary>
              {resources.map((r) => (
                <div key={r.id}>
                  <ResourceForm initial={r} onDone={reload} />
                  {r.pages.length > 0 ? (
                    <p className="muted">Used by {r.pages.join(', ')}</p>
                  ) : (
                    <ActionButton
                      label={`Delete ${r.name}`}
                      confirm={`Delete “${r.name}” from the list?`}
                      run={() => call('deleteBookingResource', { id: r.id })}
                      done={reload}
                    />
                  )}
                </div>
              ))}
            </details>
          ) : null}
        </>
      )}
    </Card>
  );
}
