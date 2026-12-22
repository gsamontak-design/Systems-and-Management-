import { useState } from 'react';
import { boxTime, call, typedTime, when } from '../api.js';
import { useTeam } from '../owners.js';
import { Card, Empty, ErrorNote, Field, Header, useAction } from '../ui.js';
import { ContactTabs } from './ContactTools.js';
import { RECORD_PATHS, RecordPicker, type RecordType } from './RecordPicker.js';

interface Item {
  key: string;
  recordType: RecordType;
  recordId: string;
  recordName: string;
  label: string;
  now: string | null;
  back: string | null;
  changedBy: string;
  changedAt: string;
  suggested: boolean;
  kept: string | null;
}
interface Plan {
  items: Item[];
  skipped: { id: string; name: string; why: string }[];
  seen: string;
  more: boolean;
}
interface Result extends Plan {
  restored: number;
  undo: Record<string, unknown> | null;
}

const KINDS: Record<RecordType, string> = {
  contact: 'People',
  company: 'Companies',
  deal: 'Deals',
};
const count = (n: number, one: string) => `${String(n)} ${n === 1 ? one : `${one}s`}`;

/** The link that opens this screen with these records chosen. */
export const restoreLink = (type: RecordType, ids: string[]) =>
  `#/restore/${[type, ...ids].join(',')}`;

/** Bringing chosen records back to how they were at a past moment. */
export function Restore({
  can,
  chosen,
}: {
  can: (op: string) => boolean;
  /** "contact,<id>,<id>" when the records were chosen on another screen. */
  chosen: string | undefined;
}) {
  const [first, ...ids] = (chosen ?? '').split(',');
  const given = first !== undefined && first in KINDS ? (first as RecordType) : null;
  const [type, setType] = useState<RecordType>(given ?? 'contact');
  const [by, setBy] = useState(ids.length > 0 ? 'picked' : 'import');
  const [picked, setPicked] = useState<{ id: string; name: string | null }[]>(
    ids.map((id) => ({ id, name: null })),
  );
  const [at, setAt] = useState(() => boxTime(new Date(Date.now() - 86_400_000)));
  const [plan, setPlan] = useState<Plan | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<Result | null>(null);
  const [undone, setUndone] = useState(false);
  const team = useTeam();
  const { busy, error, run } = useAction();

  const changed = () => {
    setPlan(null);
    setResult(null);
    setUndone(false);
  };
  const wanted = () => ({
    type,
    at: typedTime(at),
    ...(by === 'picked' ? { ids: picked.map((p) => p.id) } : { changedBy: by }),
  });
  const possible = plan?.items.filter((i) => i.kept === null) ?? [];
  const ticked = possible.filter((i) => !off.has(i.key));
  const stays = (result ?? plan)?.items.filter((i) => i.kept !== null) ?? [];
  const brought = result?.items.filter((i) => i.kept === null) ?? [];
  const unnamed = picked.filter((p) => p.name === null).length;

  return (
    <>
      <Header title="Bring records back" />
      <ContactTabs current="restore" can={can} />
      <Card title="What to bring back">
        <p>
          Puts people, companies or deals back to how they were at a moment you pick, for example
          just before an import went wrong. You see every change first, and nothing happens until
          you say so.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            changed();
            void run(async () => {
              const p = await call<Plan>('previewRestore', wanted());
              setPlan(p);
              setOff(new Set(p.items.filter((i) => !i.suggested).map((i) => i.key)));
            });
          }}
        >
          <div className="form-grid">
            <Field label="Kind of record">
              <select
                value={type}
                onChange={(e) => {
                  setType(e.target.value as RecordType);
                  setPicked([]);
                  changed();
                }}
              >
                {Object.entries(KINDS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Which ones">
              <select
                value={by}
                onChange={(e) => {
                  setBy(e.target.value);
                  changed();
                }}
              >
                <option value="picked">Ones I choose</option>
                <option value="import">All that an import changed since then</option>
                <option value="automation">All that an automation changed since then</option>
                <option value="ai">All that the AI changed since then</option>
                {team.members.map((p) => (
                  <option key={p.id} value={p.id}>
                    All that {p.name} changed since then
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Back to how it was on">
              <input
                type="datetime-local"
                required
                value={at}
                onChange={(e) => {
                  setAt(e.target.value);
                  changed();
                }}
              />
            </Field>
          </div>
          {by === 'picked' ? (
            <div>
              <RecordPicker
                key={type}
                type={type}
                label="Record to bring back"
                value=""
                onChange={(id, name) => {
                  if (id === '') return;
                  setPicked((old) => [...old.filter((p) => p.id !== id), { id, name }]);
                  changed();
                }}
              />
              {picked.length === 0 ? null : (
                <p>
                  Chosen:{' '}
                  {[
                    ...(unnamed === 0 ? [] : [count(unnamed, 'record')]),
                    ...picked.flatMap((p) => p.name ?? []),
                  ].join(', ')}{' '}
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setPicked([]);
                      changed();
                    }}
                  >
                    Clear
                  </button>
                </p>
              )}
            </div>
          ) : null}
          <p>
            <button type="submit" disabled={busy || (by === 'picked' && picked.length === 0)}>
              Show what would change
            </button>
          </p>
        </form>
        <ErrorNote error={error} />
      </Card>

      {result === null ? null : (
        <Card title={undone ? 'Undone' : 'Brought back'}>
          <p role="status">
            {undone
              ? 'The restore was undone. Everything is as it was before it.'
              : `Brought back: ${count(result.restored, 'detail')}. It is in each record's history.`}
          </p>
          {undone || result.undo === null ? null : (
            <p>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void run(() => call('restoreRecords', result.undo ?? {})).then((ok) => {
                    if (ok) setUndone(true);
                  });
                }}
              >
                Undo this restore
              </button>
            </p>
          )}
          {undone ? null : <Rows items={brought} />}
          <Stays items={stays} skipped={result.skipped} />
        </Card>
      )}

      {plan === null || result !== null ? null : (
        <Card title="What would change">
          {possible.length === 0 ? (
            <Empty>Nothing to bring back: these records are as they were then.</Empty>
          ) : (
            <>
              <Rows
                items={possible}
                ticks={{
                  off,
                  set: (key, on) => {
                    setOff((old) => {
                      const next = new Set(old);
                      if (on) next.delete(key);
                      else next.add(key);
                      return next;
                    });
                  },
                }}
              />
              {by === 'picked' || possible.every((i) => i.suggested) ? null : (
                <p className="muted">
                  Not ticked at first: details someone else changed later. Tick them to bring them
                  back too.
                </p>
              )}
              <p>
                <button
                  type="button"
                  className="primary"
                  disabled={busy || ticked.length === 0}
                  onClick={() => {
                    void run(async () => {
                      setResult(
                        await call<Result>('restoreRecords', {
                          ...wanted(),
                          only: ticked.map((i) => i.key),
                          seen: plan.seen,
                        }),
                      );
                    });
                  }}
                >
                  {`Bring back ${count(ticked.length, 'detail')}`}
                </button>
              </p>
            </>
          )}
          {plan.more ? (
            <p className="muted">
              More records match than fit in one go. Bring these back, then look again.
            </p>
          ) : null}
          <Stays items={stays} skipped={plan.skipped} />
        </Card>
      )}

      <Card title="Good to know">
        <ul className="list">
          <li>Records archived since then come out of the archive again.</li>
          <li>
            Being unsubscribed always stays. Nothing here changes who agreed to get your emails or
            texts.
          </li>
          <li>
            Can’t be brought back: erased or merged records, notes, tasks, emails, extra email
            addresses, links between people, and places on the map.
          </li>
          <li>
            Each change counts as an ordinary one, so an automation that starts when a record
            changes may start.
          </li>
          <li>Only changes since SAM began keeping field history can be brought back.</li>
        </ul>
      </Card>
    </>
  );
}

function Rows({
  items,
  ticks,
}: {
  items: Item[];
  ticks?: { off: Set<string>; set: (key: string, on: boolean) => void };
}) {
  return (
    <div className="sideways">
      <table className="table">
        <thead>
          <tr>
            {ticks === undefined ? null : <th>Bring back</th>}
            <th>Record</th>
            <th>Detail</th>
            <th>{ticks === undefined ? 'It was' : 'It is now'}</th>
            <th>Goes back to</th>
            <th>Last changed by</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.key}>
              {ticks === undefined ? null : (
                <td>
                  <input
                    type="checkbox"
                    aria-label={`${i.recordName}: ${i.label}`}
                    checked={!ticks.off.has(i.key)}
                    onChange={(e) => {
                      ticks.set(i.key, e.target.checked);
                    }}
                  />
                </td>
              )}
              <td>
                <a href={`#/${RECORD_PATHS[i.recordType]}/${i.recordId}`}>{i.recordName}</a>
              </td>
              <td>{i.label}</td>
              <td>{i.now ?? 'empty'}</td>
              <td>{i.back ?? 'empty'}</td>
              <td>
                {i.changedBy} <span className="muted small">{when(i.changedAt)}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stays({ items, skipped }: { items: Item[]; skipped: Plan['skipped'] }) {
  if (items.length + skipped.length === 0) return null;
  return (
    <>
      <h3>Stays as it is</h3>
      <ul className="list" aria-label="Stays as it is">
        {skipped.map((s) => (
          <li key={s.id}>
            {s.name}: {s.why}
          </li>
        ))}
        {items.map((i) => (
          <li key={i.key}>
            {i.recordName}, {i.label}: {i.kept}
          </li>
        ))}
      </ul>
    </>
  );
}
