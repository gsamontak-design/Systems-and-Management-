import { useState } from 'react';
import { call, day, money } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Loading, go, useAction, useLoad } from '../ui.js';
import { blankLine, LinesEditor, toLines, type LineDraft } from './Money.js';
import type { Visit } from './Visits.js';

type Can = (op: string) => boolean;
interface Props {
  visit: Visit;
  can: Can;
  done: () => void;
}

/** A line of a visit as core keeps it: what was typed, so a product keeps its own price. */
export interface VisitLine {
  productId?: string;
  name?: string;
  description?: string | null;
  quantity: number;
  unitPrice?: number;
  discountPercent?: number;
  taxPercent?: number;
}
const text = (n: number | undefined) => (n === undefined ? '' : String(n));
const draftOf = (l: VisitLine): LineDraft => ({
  ...blankLine(),
  productId: l.productId ?? '',
  name: l.name ?? '',
  description: l.description,
  quantity: String(l.quantity),
  unitPrice: text(l.unitPrice),
  discountPercent: text(l.discountPercent),
  taxPercent: text(l.taxPercent),
});

/** Products, parts and time on a visit, and the invoice made from them. */
export function VisitCost({ visit: v, can, done }: Props) {
  const rate = useLoad<{ rateCents: number | null; currency: string }>(
    can('hourlyLine') ? 'hourlyLine' : null,
  );
  const [lines, setLines] = useState<LineDraft[]>(() => v.lines.map(draftOf));
  const [saved, setSaved] = useState(true);
  const action = useAction();
  const change = (next: LineDraft[]) => {
    setLines(next);
    setSaved(false);
  };
  const save = () => call('setJobLines', { id: v.id, lines: toLines(lines) });
  if (v.invoiceId !== null) {
    return (
      <Card title="Products and time">
        <ul className="plain">
          {v.lines.map((l, i) => (
            <li key={i}>
              {l.quantity} × {l.name ?? 'Product'}
            </li>
          ))}
        </ul>
        <a href={`#/money/${v.invoiceId}`}>Open the invoice</a>
      </Card>
    );
  }
  if (!can('setJobLines') || v.status === 'cancelled') return null;
  const perHour = rate.data?.rateCents ?? null;
  return (
    <Card title="Products and time">
      {lines.length === 0 ? (
        <p className="muted">
          Add what was used and how long it took, to make the invoice from it.
        </p>
      ) : (
        <LinesEditor lines={lines} contactId={v.contactId ?? ''} onChange={change} canEmpty />
      )}
      <div className="row">
        {lines.length === 0 ? (
          <button
            type="button"
            onClick={() => {
              change([blankLine()]);
            }}
          >
            Add a product
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            change([
              ...lines.filter((l) => l.name !== '' || l.productId !== ''),
              {
                ...blankLine(),
                name: 'Time (hours)',
                quantity: String(Math.round((v.minutes / 60) * 100) / 100),
                unitPrice: perHour === null ? '' : (perHour / 100).toFixed(2),
              },
            ]);
          }}
        >
          Add time
        </button>
        {saved ? null : (
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() => {
              void action.run(save).then((ok) => {
                if (ok) {
                  setSaved(true);
                  done();
                }
              });
            }}
          >
            Save products and time
          </button>
        )}
        {v.status === 'done' && can('invoiceFromJob') && lines.length > 0 ? (
          <ActionButton
            label="Make the invoice"
            primary
            run={async () => {
              if (!saved) await save();
              const { id } = await call<{ id: string }>('invoiceFromJob', { id: v.id });
              go(`/money/${id}`);
            }}
          />
        ) : null}
      </div>
      {perHour === null || rate.data === null ? null : (
        <p className="muted small">Your hourly rate: {money(perHour, rate.data.currency)}.</p>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

export interface VisitCheck {
  text: string;
  needs: 'tick' | 'photo' | 'reading';
  required: boolean;
  done: boolean;
  reading: string | null;
}
interface Checklist {
  id: string;
  name: string;
  items: { text: string; needs: VisitCheck['needs']; required: boolean }[];
}

/** What has to be ticked, read off or photographed before the visit can be finished. */
export function VisitChecks({ visit: v, can, done }: Props) {
  const open = v.status === 'planned' && can('tickCheck');
  const lists = useLoad<Checklist[]>(open && can('visitChecklists') ? 'visitChecklists' : null);
  const [readings, setReadings] = useState<Record<number, string>>({});
  const action = useAction();
  const run = (op: string, args: Record<string, unknown>) => {
    void action.run(() => call(op, { id: v.id, ...args })).then(done);
  };
  if (v.checks.length === 0 && (!open || (lists.data ?? []).length === 0)) return null;
  return (
    <Card title="Checklist">
      <ul className="plain">
        {v.checks.map((c, i) => {
          const reading = readings[i] ?? c.reading ?? '';
          return (
            <li key={i} className="row">
              <label className="check">
                <input
                  type="checkbox"
                  checked={c.done}
                  disabled={!open || action.busy}
                  onChange={(e) => {
                    run('tickCheck', { check: { index: i, done: e.target.checked, reading } });
                  }}
                />
                {c.text}
              </label>
              {c.needs === 'reading' ? (
                <input
                  aria-label={`${c.text}: what you read off`}
                  placeholder="What you read off"
                  disabled={!open || c.done}
                  value={reading}
                  onChange={(e) => {
                    setReadings({ ...readings, [i]: e.target.value });
                  }}
                />
              ) : null}
              <span className="muted small">
                {[c.needs === 'photo' ? 'needs a photo' : null, c.required ? null : 'optional']
                  .filter((x) => x !== null)
                  .join(', ')}
              </span>
            </li>
          );
        })}
      </ul>
      {open && (lists.data ?? []).length > 0 ? (
        <Field label={v.checks.length === 0 ? 'Use a checklist' : 'Use another checklist'}>
          <select
            value=""
            disabled={action.busy}
            onChange={(e) => {
              if (
                v.checks.some((c) => c.done) &&
                !window.confirm('Start with another checklist? What is ticked now is lost.')
              ) {
                return;
              }
              const checklistId = e.target.value;
              run('useChecklist', checklistId === 'none' ? {} : { checklistId });
            }}
          >
            <option value="">Choose…</option>
            {lists.data?.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
            {v.checks.length === 0 ? null : <option value="none">No checklist</option>}
          </select>
        </Field>
      ) : null}
      <ErrorNote error={action.error ?? lists.error} />
    </Card>
  );
}

/** Tells the customer someone is on the way. */
export function OnMyWay({ visit: v, can, done }: Props) {
  const [minutes, setMinutes] = useState('20');
  if (v.status !== 'planned' || v.contactPhone === null || !can('onMyWay')) return null;
  return (
    <Card title="On the way">
      <div className="row">
        <Field label="Minutes until you are there">
          <input
            type="number"
            min="1"
            max="240"
            value={minutes}
            onChange={(e) => {
              setMinutes(e.target.value);
            }}
          />
        </Field>
        <ActionButton
          label="Text “on my way”"
          run={() => call('onMyWay', { id: v.id, minutes: Number(minutes) })}
          done={done}
        />
      </div>
      {v.onWayAt === null ? null : <p role="status">The customer was told on {day(v.onWayAt)}.</p>}
    </Card>
  );
}

const NEEDS: [VisitCheck['needs'], string][] = [
  ['tick', 'a tick'],
  ['photo', 'a photo'],
  ['reading', 'something read off'],
];

/** The checklists visits can use: a name and what has to be checked. */
export function VisitChecklistsCard({ can }: { can: Can }) {
  const lists = useLoad<Checklist[]>('visitChecklists');
  const [editing, setEditing] = useState<(Omit<Checklist, 'id'> & { id?: string }) | null>(null);
  const action = useAction();
  if (!can('saveVisitChecklist')) return null;
  const item = { text: '', needs: 'tick' as const, required: true };
  const set = (i: number, patch: Partial<Checklist['items'][number]>) => {
    if (editing === null) return;
    setEditing({
      ...editing,
      items: editing.items.map((x, k) => (k === i ? { ...x, ...patch } : x)),
    });
  };
  return (
    <Card title="Checklists for visits">
      {lists.data === null ? (
        lists.error === null ? (
          <Loading what="checklists" />
        ) : null
      ) : lists.data.length === 0 && editing === null ? (
        <Empty>No checklists yet. Make one for each kind of job, such as a boiler service.</Empty>
      ) : (
        <ul className="plain">
          {lists.data.map((l) => (
            <li key={l.id} className="row">
              {l.name}
              <span className="muted">
                {l.items.length === 1 ? '1 thing' : `${String(l.items.length)} things`} to check
              </span>
              <button
                type="button"
                aria-label={`Change checklist ${l.name}`}
                onClick={() => {
                  setEditing(l);
                }}
              >
                Change
              </button>
              <ActionButton
                label="Delete"
                confirm={`Delete the checklist “${l.name}”? Visits that use it keep it.`}
                run={() => call('deleteVisitChecklist', { id: l.id })}
                done={lists.reload}
              />
            </li>
          ))}
        </ul>
      )}
      {editing === null ? (
        <button
          type="button"
          onClick={() => {
            setEditing({ name: '', items: [item] });
          }}
        >
          New checklist
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const { id, name, items } = editing;
            void action
              .run(() =>
                call('saveVisitChecklist', {
                  ...(id === undefined ? {} : { id }),
                  checklist: { name, items: items.filter((x) => x.text.trim() !== '') },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setEditing(null);
                  lists.reload();
                }
              });
          }}
        >
          <Field label="Name of the checklist">
            <input
              required
              value={editing.name}
              onChange={(e) => {
                setEditing({ ...editing, name: e.target.value });
              }}
            />
          </Field>
          {editing.items.map((x, i) => (
            <div key={i} className="row">
              <input
                aria-label={`Check ${String(i + 1)}`}
                placeholder="What to check"
                value={x.text}
                onChange={(e) => {
                  set(i, { text: e.target.value });
                }}
              />
              <select
                aria-label={`Check ${String(i + 1)} needs`}
                value={x.needs}
                onChange={(e) => {
                  set(i, { needs: e.target.value as VisitCheck['needs'] });
                }}
              >
                {NEEDS.map(([value, label]) => (
                  <option key={value} value={value}>
                    needs {label}
                  </option>
                ))}
              </select>
              <label className="check">
                <input
                  type="checkbox"
                  checked={x.required}
                  onChange={(e) => {
                    set(i, { required: e.target.checked });
                  }}
                />
                Must be done
              </label>
            </div>
          ))}
          <div className="row">
            <button
              type="button"
              onClick={() => {
                setEditing({ ...editing, items: [...editing.items, item] });
              }}
            >
              Add a check
            </button>
            <button type="submit" className="primary" disabled={action.busy}>
              Save checklist
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error ?? lists.error} />
    </Card>
  );
}
