import { useState } from 'react';
import { call, day, downloadFrom, ownMoney } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { MoneyTabs } from './Money.js';
import { RangePicker, type Period } from './MoneyExtras.js';

type Program = 'xero' | 'quickbooks' | 'sage' | 'zoho' | 'gnucash';
type Kind = 'invoice' | 'credit_note' | 'payment' | 'refund' | 'expense';
type Codes = Record<string, string>;
interface Setup {
  currency: string;
  sales: string;
  bank: string;
  expenses: string;
  categories: Codes;
  saleTax: Codes;
  costTax: Codes;
  customer: string;
  supplier: string;
  receivable: string;
  payable: string;
  dates: string;
}
interface Row {
  kind: Kind;
  id: string;
  label: string;
  name: string;
  date: string;
  currency: string;
  cents: number;
}
interface Preview {
  from: string;
  to: string;
  totals: { kind: Kind; currency: string; count: number; cents: number; taxCents: number }[];
  ready: Row[];
  byHand: (Row & { why: string })[];
  alreadySent: number;
  changed: { label: string; what: string }[];
  missing: string[];
  notes: string[];
  categories: string[];
  saleRates: number[];
  costRates: number[];
}

const PROGRAMS: Record<Program, string> = {
  gnucash: 'GnuCash (free)',
  zoho: 'Zoho Books',
  xero: 'Xero',
  quickbooks: 'QuickBooks Online',
  sage: 'Sage 50',
};
const KINDS: Record<Kind, string> = {
  invoice: 'Invoices',
  credit_note: 'Credit notes',
  payment: 'Payments',
  refund: 'Refunds',
  expense: 'Expenses',
};

/** Files with invoices, payments and expenses for an accounting program. */
export function Accounting({ can }: { can: (op: string) => boolean }) {
  const [program, setProgram] = useState<Program>('gnucash');
  const [period, setPeriod] = useState<Period>({ period: 'last_month' });
  const [note, setNote] = useState<string | null>(null);
  const all = useLoad<{ setup: Setup; preview: Preview }>('accounting', { program, period });
  const p = all.data?.preview;
  const mark = (rows: Row[]) => async () => {
    const r = await call<{ marked: number; changed: number }>('markAccountingSent', {
      program,
      period,
      records: rows.map(({ kind, id, cents }) => ({ kind, id, cents })),
    });
    setNote(
      `${String(r.marked)} marked as put in.${r.changed === 0 ? '' : ` ${String(r.changed)} changed meanwhile and will come again.`}`,
    );
    all.reload();
  };
  return (
    <>
      <Header title="Accounting files">
        <RangePicker
          start="last_month"
          onChange={(next) => {
            setNote(null);
            setPeriod(next);
          }}
        />
      </Header>
      <MoneyTabs current="accounting" can={can} />
      <p>
        Take your invoices, credit notes, payments and expenses to your accounting program as files.
        SAM makes the files on this Mac; you import them there.
      </p>
      <Field label="Your accounting program">
        <select
          value={program}
          onChange={(e) => {
            setNote(null);
            setProgram(e.target.value as Program);
          }}
        >
          {Object.entries(PROGRAMS).map(([k, name]) => (
            <option key={k} value={k}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      <p className="muted">
        Wave and Manager are not here: SAM could not confirm what their import files must look like.
      </p>
      <ErrorNote error={all.error} />
      {all.data === null || p === undefined ? (
        <Loading what="the books" />
      ) : (
        <>
          <Card title="What goes into the files">
            <p className="muted">
              {day(p.from)} to {day(p.to)}.{' '}
              {p.alreadySent === 0 ? '' : `${String(p.alreadySent)} already put in are left out.`}
            </p>
            {p.totals.length === 0 ? (
              <Empty>Nothing new in this period.</Empty>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>What</th>
                      <th>How many</th>
                      <th>Total</th>
                      <th>Of which tax</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.totals.map((t) => (
                      <tr key={`${t.kind}${t.currency}`}>
                        <td>{KINDS[t.kind]}</td>
                        <td>{t.count}</td>
                        <td>{ownMoney(t.cents, t.currency)}</td>
                        <td>
                          {t.kind === 'payment' || t.kind === 'refund'
                            ? '—'
                            : ownMoney(t.taxCents, t.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {p.missing.length === 0 ? null : (
              <p role="alert">Fill in below first: {p.missing.join(', ')}.</p>
            )}
            <ul>
              {p.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
            <div className="row">
              {p.missing.length > 0 || p.ready.length + p.byHand.length === 0 ? null : (
                <ActionButton
                  label="Download the files"
                  primary
                  run={() =>
                    downloadFrom(
                      'accountingFiles',
                      { program, period },
                      `${program} ${p.from} to ${p.to}.zip`,
                    )
                  }
                />
              )}
              {p.ready.length === 0 || p.missing.length > 0 ? null : (
                <ActionButton
                  key={`mark ${String(p.ready.length)}`}
                  label="Mark these as put in"
                  confirm="Did the import work, and do the totals there match the ones above? SAM leaves these out from now on."
                  run={mark(p.ready)}
                />
              )}
              {p.alreadySent === 0 ? null : (
                <ActionButton
                  label="Take the marks off"
                  confirm="Only do this when you removed them from your accounting program. The next files hold them again."
                  run={async () => {
                    await call('unmarkAccountingSent', { program, period });
                    setNote('The marks of this period are off.');
                    all.reload();
                  }}
                />
              )}
            </div>
            {note === null ? null : (
              <p className="good" role="status">
                {note}
              </p>
            )}
          </Card>
          {p.changed.length === 0 ? null : (
            <Card title="Changed after you put it in">
              <p>Correct these by hand in your accounting program.</p>
              <ul>
                {p.changed.map((c) => (
                  <li key={c.label + c.what}>
                    {c.label}: {c.what}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {p.byHand.length === 0 ? null : (
            <Card title="To type in by hand">
              <p>These can’t go in from a file. They are in the download as a list.</p>
              <ul>
                {p.byHand.map((b) => (
                  <li key={b.id}>
                    {b.label}, {b.name}, {ownMoney(b.cents, b.currency)}: {b.why}
                  </li>
                ))}
              </ul>
              <ActionButton
                key={`hand ${String(p.byHand.length)}`}
                label="I typed these in"
                confirm="Leave these out from now on?"
                run={mark(p.byHand)}
              />
            </Card>
          )}
          <Codes
            key={program}
            program={program}
            setup={all.data.setup}
            preview={p}
            saved={() => {
              setNote(null);
              all.reload();
            }}
          />
        </>
      )}
    </>
  );
}

/** Accounts and tax codes, set once for each program. */
function Codes({
  program,
  setup,
  preview,
  saved,
}: {
  program: Program;
  setup: Setup;
  preview: Preview;
  saved: () => void;
}) {
  const [s, setS] = useState(setup);
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  const change = (next: Partial<Setup>) => {
    setDone(false);
    setS({ ...s, ...next });
  };
  const text = (
    key: 'currency' | 'sales' | 'bank' | 'expenses' | 'customer' | 'supplier' | 'receivable' | 'payable',
    label: string,
  ) => (
    <Field label={label}>
      <input
        value={s[key]}
        onChange={(e) => {
          change({ [key]: e.target.value });
        }}
      />
    </Field>
  ); // prettier-ignore
  const codes = (key: 'saleTax' | 'costTax' | 'categories', names: string[], label: (n: string) => string) =>
    names.map((n) => (
      <Field key={`${key}${n}`} label={label(n)}>
        <input
          value={s[key][n] ?? ''}
          onChange={(e) => {
            change({ [key]: { ...s[key], [n]: e.target.value } });
          }}
        />
      </Field>
    )); // prettier-ignore
  const rates = (now: number[], known: Codes) =>
    [...new Set([...now.map(String), ...Object.keys(known)])].sort((a, b) => Number(b) - Number(a));
  const percent = (n: string) => `${String(Number(n) / 100)}%`;
  const own = program === 'sage' || program === 'gnucash';
  return (
    <Card title="Accounts and tax codes">
      <p>
        Write them exactly as they are in {PROGRAMS[program]}. Your accountant can tell you which
        ones to use.
      </p>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await call('saveAccountingSetup', { program, setup: s });
            setDone(true);
            saved();
          });
        }}
      >
        {text('currency', 'Currency of your books')}
        {program === 'quickbooks' ? null : text('sales', 'Account for sales')}
        {own ? text('expenses', 'Account for expenses') : null}
        {program === 'sage' ? text('bank', 'Bank account') : null}
        {own ? text('customer', program === 'sage' ? 'Customer account for all sales from SAM' : 'Customer number for all sales from SAM') : null}
        {program === 'gnucash' ? text('supplier', 'Supplier number for all expenses from SAM') : null}
        {program === 'gnucash' ? text('receivable', 'Account for money owed to you') : null}
        {program === 'gnucash' ? text('payable', 'Account for money you owe') : null}
        {codes('saleTax', rates(preview.saleRates, s.saleTax), (n) => `Tax code for sales with ${percent(n)}`)}
        {codes('costTax', own ? rates(preview.costRates, s.costTax) : [], (n) => `Tax code for costs with ${percent(n)}`)}
        {codes('categories', own ? [...new Set([...preview.categories, ...Object.keys(s.categories)])] : [], (n) => `Another account for “${n}” (optional)`)}
        {program === 'sage' || program === 'zoho' ? null : (
          <Field label="How dates are written there">
            <select
              value={s.dates}
              onChange={(e) => {
                change({ dates: e.target.value });
              }}
            >
              <option value="dmy">31/12/2026</option>
              <option value="mdy">12/31/2026</option>
              <option value="ymd">2026-12-31</option>
            </select>
          </Field>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save the codes
          </button>
          {done ? (
            <span className="good" role="status">
              Saved.
            </span>
          ) : null}
        </div>
      </form>
    </Card>
  ); // prettier-ignore
}
