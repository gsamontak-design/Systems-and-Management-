import { useState } from 'react';
import { call, day, ownMoney } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { MoneyTabs } from './Money.js';
import { base64 } from './RecordCards.js';

type Can = (op: string) => boolean;

interface Part {
  invoiceId: string;
  label: string;
  cents: number;
}
interface Line {
  id: string;
  bookedOn: string;
  cents: number;
  currency: string;
  payer: string;
  reference: string;
  status: 'new' | 'recorded' | 'aside';
  parts: Part[];
}
interface Waiting extends Line {
  sure: boolean;
  over: number;
  why: string;
}
interface Open {
  id: string;
  number: number;
  currency: string;
  balanceCents: number;
}
interface Loaded {
  waiting: Waiting[];
  done: Line[];
  files: { id: string; name: string; addedAt: string; lines: number; recorded: number }[];
  open: Open[];
}
interface Layout {
  date: number;
  order: 'dmy' | 'mdy';
  amount: number;
  decimal: '.' | ',';
  payer: number | null;
  reference: number | null;
  direction: number | null;
  inWord: string;
  currencyColumn: number | null;
  currency: string;
}
interface Table {
  columns: string[];
  rows: string[][];
  layout: Layout | null;
}
type Answer =
  | { needsLayout: Table }
  | { added: number; known: number; left: { out: number; pending: number; unread: number } };

const count = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;

function summary(a: Exclude<Answer, { needsLayout: Table }>): string {
  return [
    a.added === 0 ? 'Nothing new in this file.' : `${count(a.added, 'new payment')} found.`,
    a.known === 0 ? '' : `${String(a.known)} already known, not counted again.`,
    a.left.out === 0 ? '' : `${String(a.left.out)} left out: money that went out or back.`,
    a.left.pending === 0 ? '' : `${String(a.left.pending)} left out: not booked yet.`,
    a.left.unread === 0
      ? ''
      : `${count(a.left.unread, 'line')} could not be read. Compare with your bank.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Payments from the bank's own file, matched to open invoices. */
export function BankFiles({ can }: { can: Can }) {
  const all = useLoad<Loaded>('bankFiles');
  const [note, setNote] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ name: string; data: string; table: Table } | null>(null);
  const [again, setAgain] = useState(false);
  const { busy, error, run } = useAction();
  const read = async (file: { name: string; data: string }, layout?: Layout) => {
    const r = await call<Answer>('addBankFile', {
      ...file,
      ...(layout === undefined ? { askAgain: again } : { layout }),
    });
    if ('needsLayout' in r) {
      setAsking({ ...file, table: r.needsLayout });
      return;
    }
    setAsking(null);
    setAgain(false);
    setNote(summary(r));
    all.reload();
  };
  const after = (text: string) => {
    setNote(text);
    all.reload();
  };
  return (
    <>
      <Header title="Bank payments" />
      <MoneyTabs current="bank-payments" can={can} />
      <p>
        Download your payments from your bank’s website, as CAMT.053, OFX or CSV, and choose the
        file here. It is read on this Mac and goes nowhere else. SAM finds the invoices; you decide.
      </p>
      <Card title="Read a bank file">
        <Field label="The file from your bank">
          <input
            type="file"
            accept=".xml,.ofx,.qfx,.csv,.txt"
            disabled={busy}
            onChange={(e) => {
              const input = e.target;
              const file = input.files?.[0];
              if (file === undefined) return;
              setNote(null);
              setAsking(null);
              void run(async () => {
                await read({ name: file.name, data: await base64(file) });
              }).then(() => {
                // So the same file can be chosen again.
                input.value = '';
              });
            }}
          />
        </Field>
        <label>
          <input
            type="checkbox"
            checked={again}
            onChange={(e) => {
              setAgain(e.target.checked);
            }}
          />{' '}
          Ask me again which column is what (CSV only)
        </label>
        <ErrorNote error={error} />
        {note === null ? null : (
          <p className="good" role="status">
            {note}
          </p>
        )}
      </Card>
      {asking === null ? null : (
        <Columns
          table={asking.table}
          save={(layout) => read({ name: asking.name, data: asking.data }, layout)}
          cancel={() => {
            setAsking(null);
          }}
        />
      )}
      {all.error === null ? null : <ErrorNote error={all.error} />}
      {all.data === null ? (
        <Loading what="payments" />
      ) : (
        <>
          <ToRecord
            key={all.data.waiting.map((w) => w.id).join()}
            waiting={all.data.waiting}
            open={all.data.open}
            after={after}
          />
          <Done lines={all.data.done} after={after} />
          {all.data.files.length === 0 ? null : (
            <Card title="Files read">
              <ul className="plain">
                {all.data.files.map((f) => (
                  <li key={f.id}>
                    {f.name}, {day(f.addedAt)}: {count(f.lines, 'payment')}, {f.recorded} recorded{' '}
                    {f.recorded > 0 ? null : (
                      <ActionButton
                        label={`Forget ${f.name}`}
                        confirm="Forget this file and the payments found in it? Nothing from it is recorded."
                        run={() => call('removeBankFile', { id: f.id })}
                        done={() => {
                          after('Forgotten.');
                        }}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </>
  );
}

/** Which column is what, asked once for each bank. */
function Columns({
  table,
  save,
  cancel,
}: {
  table: Table;
  save: (l: Layout) => Promise<void>;
  cancel: () => void;
}) {
  const [l, setL] = useState<Layout>(
    table.layout ?? {
      date: -1, order: 'dmy', amount: -1, decimal: '.', payer: null, reference: null,
      direction: null, inWord: '', currencyColumn: null, currency: '',
    }, // prettier-ignore
  );
  const { busy, error, run } = useAction();
  const pick = (
    key: 'date' | 'amount' | 'payer' | 'reference' | 'direction' | 'currencyColumn',
    label: string,
    needed = false,
  ) => (
    <Field label={label}>
      <select
        required={needed}
        value={l[key] === null || l[key] === -1 ? '' : String(l[key])}
        onChange={(e) => {
          setL({ ...l, [key]: e.target.value === '' ? null : Number(e.target.value) });
        }}
      >
        <option value="">{needed ? 'Choose' : 'There is none'}</option>
        {table.columns.map((c, i) => (
          <option key={i} value={i}>
            {c}
          </option>
        ))}
      </select>
    </Field>
  );
  return (
    <Card title="Which column is what?">
      <p>SAM remembers this for the next file from this bank. These are the first lines:</p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {table.columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((r, i) => (
              <tr key={i}>
                {table.columns.map((_, k) => (
                  <td key={k}>{r[k]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => save(l));
        }}
      >
        {pick('date', 'Date', true)}
        <Field label="How dates are written">
          <select
            value={l.order}
            onChange={(e) => {
              setL({ ...l, order: e.target.value as Layout['order'] });
            }}
          >
            <option value="dmy">Day first: 31/12/2026</option>
            <option value="mdy">Month first: 12/31/2026</option>
          </select>
        </Field>
        {pick('amount', 'Amount (or money in)', true)}
        <Field label="How amounts are written">
          <select
            value={l.decimal}
            onChange={(e) => {
              setL({ ...l, decimal: e.target.value as Layout['decimal'] });
            }}
          >
            <option value=".">1,234.56</option>
            <option value=",">1.234,56</option>
          </select>
        </Field>
        {pick('payer', 'Who paid')}
        {pick('reference', 'Text or reference')}
        {pick('direction', 'In or out (only if amounts have no minus)')}
        {l.direction === null ? null : (
          <Field label="What it says for money in">
            <input
              required
              value={l.inWord}
              onChange={(e) => {
                setL({ ...l, inWord: e.target.value });
              }}
            />
          </Field>
        )}
        {pick('currencyColumn', 'Currency column')}
        <Field label="Currency of this account">
          <input
            required
            maxLength={3}
            placeholder="EUR"
            value={l.currency}
            onChange={(e) => {
              setL({ ...l, currency: e.target.value });
            }}
          />
        </Field>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Read the file
          </button>
          <button type="button" onClick={cancel}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

const paidBy = (l: Line) => [l.payer || 'No name', l.reference].filter(Boolean).join(': ');

function ToRecord({
  waiting,
  open,
  after,
}: {
  waiting: Waiting[];
  open: Open[];
  after: (text: string) => void;
}) {
  const [on, setOn] = useState(() => new Set(waiting.filter((w) => w.sure).map((w) => w.id)));
  const [own, setOwn] = useState<Record<string, Part[]>>({});
  const partsOf = (w: Waiting) => own[w.id] ?? w.parts;
  const chosen = waiting.filter((w) => on.has(w.id) && partsOf(w).length > 0);
  if (waiting.length === 0) {
    return (
      <Card title="Payments to check">
        <Empty>Nothing is waiting.</Empty>
      </Card>
    );
  }
  return (
    <Card title="Payments to check">
      <p>
        SAM ticked the ones it is sure of. Look at the others, and tick them when they are right.
      </p>
      <ul className="plain">
        {waiting.map((w) => {
          const parts = partsOf(w);
          const rest = w.cents - parts.reduce((n, p) => n + p.cents, 0);
          const title = `${ownMoney(w.cents, w.currency)}, ${paidBy(w)}`;
          return (
            <li key={w.id}>
              <label>
                <input
                  type="checkbox"
                  aria-label={`Record ${title}`}
                  checked={on.has(w.id) && parts.length > 0}
                  disabled={parts.length === 0}
                  onChange={(e) => {
                    const next = new Set(on);
                    if (e.target.checked) next.add(w.id);
                    else next.delete(w.id);
                    setOn(next);
                  }}
                />{' '}
                <strong>{ownMoney(w.cents, w.currency)}</strong> on {day(w.bookedOn)}, {paidBy(w)}{' '}
                <Badge tone={w.sure ? 'good' : 'warn'}>{w.sure ? 'Fits' : 'Please check'}</Badge>
              </label>
              <p className="muted">
                {own[w.id] === undefined ? w.why : 'Divided by you.'}{' '}
                {parts.length === 0
                  ? ''
                  : `For ${parts.map((p) => `${p.label} (${ownMoney(p.cents, w.currency)})`).join(', ')}.`}
                {parts.length > 0 && rest > 0
                  ? ` ${ownMoney(rest, w.currency)} is left over: SAM makes a task for it.`
                  : ''}
              </p>
              <div className="row">
                <Divide
                  line={w}
                  parts={parts}
                  open={open.filter((o) => o.currency === w.currency)}
                  change={(next) => {
                    setOwn({ ...own, [w.id]: next });
                    setOn(new Set(on).add(w.id));
                  }}
                />
                <ActionButton
                  label="Set aside"
                  run={() => call('setBankLineAside', { id: w.id })}
                  done={() => {
                    after('Set aside. You find it under “Already dealt with”.');
                  }}
                />
              </div>
            </li>
          );
        })}
      </ul>
      {chosen.length === 0 ? null : (
        <ActionButton
          key={chosen.map((c) => c.id).join()}
          label={`Record ${count(chosen.length, 'payment')}`}
          primary
          run={async () => {
            const r = await call<{ recorded: number; over: number; problems: string[] }>(
              'recordBankLines',
              {
                lines: chosen.map((w) => ({
                  lineId: w.id,
                  parts: partsOf(w).map((p) => ({ invoiceId: p.invoiceId, cents: p.cents })),
                })),
              },
            );
            after(
              [
                `${count(r.recorded, 'payment')} recorded.`,
                r.over === 0 ? '' : 'There is a task for what was paid too much.',
                r.problems.length === 0 ? '' : `Not recorded: ${r.problems.join('; ')}`,
              ]
                .filter(Boolean)
                .join(' '),
            );
          }}
        />
      )}
    </Card>
  );
}

/** Choosing other invoices for one payment. */
function Divide({
  line,
  parts,
  open,
  change,
}: {
  line: Waiting;
  parts: Part[];
  open: Open[];
  change: (parts: Part[]) => void;
}) {
  const [shown, setShown] = useState(false);
  if (!shown) {
    return (
      <button
        type="button"
        onClick={() => {
          setShown(true);
        }}
      >
        Choose invoices
      </button>
    );
  }
  const left = line.cents - parts.reduce((n, p) => n + p.cents, 0);
  const others = open.filter((o) => !parts.some((p) => p.invoiceId === o.id));
  return (
    <div className="form-grid">
      {parts.map((p) => (
        <Field key={p.invoiceId} label={`${p.label}, amount (${line.currency})`}>
          <div className="row">
            <input
              type="number"
              min="0.01"
              step="0.01"
              defaultValue={(p.cents / 100).toFixed(2)}
              onChange={(e) => {
                const cents = Math.round(Number(e.target.value) * 100);
                if (cents > 0)
                  change(parts.map((x) => (x.invoiceId === p.invoiceId ? { ...x, cents } : x)));
              }}
            />
            <button
              type="button"
              aria-label={`Not for ${p.label}`}
              onClick={() => {
                change(parts.filter((x) => x.invoiceId !== p.invoiceId));
              }}
            >
              Remove
            </button>
          </div>
        </Field>
      ))}
      <Field label="Add an open invoice">
        <select
          value=""
          disabled={left <= 0}
          onChange={(e) => {
            const o = open.find((x) => x.id === e.target.value);
            if (o === undefined) return;
            const cents = Math.min(left, o.balanceCents);
            change([...parts, { invoiceId: o.id, label: `INV-${String(o.number)}`, cents }]);
          }}
        >
          <option value="">{left <= 0 ? 'All of it is divided' : 'Choose'}</option>
          {others.map((o) => (
            <option key={o.id} value={o.id}>
              INV-{o.number}, {ownMoney(o.balanceCents, o.currency)} to pay
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

function Done({ lines, after }: { lines: Line[]; after: (text: string) => void }) {
  if (lines.length === 0) return null;
  return (
    <Card title="Already dealt with">
      <ul className="plain">
        {lines.map((l) => (
          <li key={l.id}>
            <strong>{ownMoney(l.cents, l.currency)}</strong> on {day(l.bookedOn)}, {paidBy(l)}{' '}
            {l.status === 'aside' ? (
              <Badge>Set aside</Badge>
            ) : (
              l.parts.map((p) => (
                <span key={p.invoiceId}>
                  <a href={`#/money/${p.invoiceId}`}>{p.label}</a>{' '}
                  {ownMoney(p.cents, l.currency)}{' '}
                </span>
              ))
            )}{' '}
            <ActionButton
              label={l.status === 'aside' ? 'Bring back' : 'Undo'}
              {...(l.status === 'aside'
                ? {}
                : {
                    confirm: 'Take this payment off the invoices again? They count as open then.',
                  })}
              run={() => call('undoBankLine', { id: l.id })}
              done={() => {
                after(l.status === 'aside' ? 'It is waiting again.' : 'Undone.');
              }}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}
