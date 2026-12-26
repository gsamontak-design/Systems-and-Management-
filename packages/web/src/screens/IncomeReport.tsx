import { Fragment, useState } from 'react';
import { call, day, ownMoney, saveFile } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useLoad } from '../ui.js';
import { MoneyTabs } from './Money.js';

type Can = (op: string) => boolean;
type What = 'start' | 'new' | 'more' | 'less' | 'ended' | 'end';

interface Month {
  month: string;
  until: string;
  currency: string;
  start: number;
  new: number;
  more: number;
  less: number;
  ended: number;
  end: number;
  count: number;
}
interface Report {
  months: Month[];
  noValue: number;
  rateOf: string | null;
  leftOut: string[];
}
interface Item {
  id: string;
  kind: 'repeat invoice' | 'contract';
  name: string;
  who: string;
  contactId: string | null;
  companyId: string | null;
  before: number;
  after: number;
  again: boolean;
}

const COLUMNS: [What, string][] = [
  ['start', 'At the start'],
  ['new', 'New'],
  ['more', 'More'],
  ['less', 'Less'],
  ['ended', 'Ended'],
  ['end', 'At the end'],
];
const monthName = (month: string) =>
  new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${month}-01T12:00:00Z`),
  );

/** What contracts and repeat invoices bring in, month by month, and why it changed. */
export function IncomeReport({ can }: { can: Can }) {
  const [months, setMonths] = useState(12);
  const [currency, setCurrency] = useState('');
  const [open, setOpen] = useState<{ month: string; of: string; what: What } | null>(null);
  const options = { months, ...(currency === '' ? {} : { currency }) };
  const setup = useLoad<{ home: string }>(can('currencies') ? 'currencies' : null);
  const r = useLoad<Report>('incomeReport', options);
  const d = r.data;
  const kinds = [...new Set((d?.months ?? []).map((m) => m.currency))];
  return (
    <>
      <Header title="Income over time">
        <ActionButton
          label="Save as a file"
          run={async () => {
            const f = await call<{ name: string; csv: string }>('incomeReportFile', options);
            saveFile(f.name, f.csv, 'text/csv');
          }}
        />
      </Header>
      <MoneyTabs current="income" can={can} />
      <p>
        What your contracts and repeat invoices bring in each month, before tax, and why it went up
        or down. A yearly amount counts for a twelfth each month. This is what was agreed, not what
        was paid.
      </p>
      <div className="row">
        <Field label="Months to show">
          <select
            value={String(months)}
            onChange={(e) => {
              setOpen(null);
              setMonths(Number(e.target.value));
            }}
          >
            {[6, 12, 24, 36].map((n) => (
              <option key={n} value={n}>
                {n} months
              </option>
            ))}
          </select>
        </Field>
        <Field label="Currencies">
          <select
            value={currency}
            onChange={(e) => {
              setOpen(null);
              setCurrency(e.target.value);
            }}
          >
            <option value="">Each on its own</option>
            {setup.data === null ? null : (
              <option value={setup.data.home}>All in {setup.data.home}</option>
            )}
          </select>
        </Field>
      </div>
      <ErrorNote error={r.error} />
      {d === null ? (
        <Loading what="the report" />
      ) : (
        <>
          {d.rateOf === null ? null : (
            <p className="muted">
              Every month uses the exchange rate of {day(d.rateOf)}, so a moving rate does not look
              like a customer paying more or less.
            </p>
          )}
          {d.leftOut.length === 0 ? null : (
            <p className="error">
              Not counted, because SAM has no exchange rate: {d.leftOut.join(', ')}.
            </p>
          )}
          {d.noValue === 0 ? null : (
            <p>
              {d.noValue === 1
                ? '1 contract is not in this report, because SAM does not know what it brings in.'
                : `${String(d.noValue)} contracts are not in this report, because SAM does not know what they bring in.`}{' '}
              <a href="#/contracts">Fill in the amount</a> to count it.
            </p>
          )}
          {kinds.length === 0 ? (
            <Empty>No contract or repeat invoice brings in money yet.</Empty>
          ) : null}
          {kinds.map((c) => {
            const mine = d.months.filter((m) => m.currency === c);
            return (
              <Card key={c} title={`In ${c}`}>
                <Chart months={mine} currency={c} />
                <p className="muted small">Press an amount to see who is behind it.</p>
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Month</th>
                        {COLUMNS.map(([k, label]) => (
                          <th key={k}>{label}</th>
                        ))}
                        <th>How many</th>
                      </tr>
                    </thead>
                    <tbody>
                      {mine.map((m) => (
                        <Fragment key={m.month}>
                          <tr>
                            <td>{monthName(m.month)}</td>
                            {COLUMNS.map(([k, label]) => {
                              const sign =
                                k === 'new' || k === 'more'
                                  ? '+'
                                  : k === 'less' || k === 'ended'
                                    ? '−'
                                    : '';
                              const on =
                                open?.month === m.month && open.of === c && open.what === k;
                              return (
                                <td key={k}>
                                  {m[k] === 0 ? (
                                    '—'
                                  ) : (
                                    <button
                                      type="button"
                                      className="link"
                                      aria-expanded={on}
                                      aria-label={`${label}, ${monthName(m.month)}: ${ownMoney(m[k], c)}`}
                                      onClick={() => {
                                        setOpen(on ? null : { month: m.month, of: c, what: k });
                                      }}
                                    >
                                      {sign}
                                      {ownMoney(m[k], c)}
                                    </button>
                                  )}
                                </td>
                              );
                            })}
                            <td>{m.count}</td>
                          </tr>
                          {open?.month === m.month && open.of === c ? (
                            <tr>
                              <td colSpan={COLUMNS.length + 2}>
                                <Behind args={{ ...options, ...open }} what={open.what} />
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="muted small">
                  The last month is counted up to {day(mine.at(-1)?.until ?? null)}. A repeat
                  invoice stops counting on the day it was cancelled.
                </p>
              </Card>
            );
          })}
        </>
      )}
    </>
  );
}

/** Income at the end of each month. The table below holds the same numbers. */
function Chart({ months, currency }: { months: Month[]; currency: string }) {
  const [W, H] = [720, 160];
  const most = Math.max(1, ...months.map((m) => m.end));
  const wide = W / months.length;
  const last = months.at(-1);
  return (
    <figure className="income-chart">
      <figcaption className="muted small">
        Income a month, at the end of each month. Highest: {ownMoney(most, currency)}
      </figcaption>
      <svg
        viewBox={`0 0 ${String(W)} ${String(H)}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Income a month in ${currency}: ${ownMoney(months[0]?.start ?? 0, currency)} at the start and ${ownMoney(last?.end ?? 0, currency)} at the end.`}
      >
        {months.map((m, i) => {
          const h = (m.end / most) * (H - 4);
          return (
            <rect key={m.month} x={i * wide + wide * 0.12} y={H - h} width={wide * 0.76} height={h}>
              <title>{`${monthName(m.month)}: ${ownMoney(m.end, currency)}`}</title>
            </rect>
          );
        })}
      </svg>
      <div className="income-ends small muted" aria-hidden="true">
        <span>{monthName(months[0]?.month ?? '2026-01')}</span>
        <span>{monthName(last?.month ?? '2026-01')}</span>
      </div>
    </figure>
  );
}

function Behind({
  args,
  what,
}: {
  args: { month: string; of: string; what: What; months: number; currency?: string };
  what: What;
}) {
  const r = useLoad<Item[]>('incomeBehind', args);
  if (r.error !== null) return <ErrorNote error={r.error} />;
  if (r.data === null) return <Loading what="who is behind it" />;
  const m = (cents: number) => ownMoney(cents, args.of);
  return (
    <ul className="plain">
      {r.data.map((x) => {
        const page =
          x.companyId !== null
            ? `#/companies/${x.companyId}`
            : x.contactId !== null
              ? `#/contacts/${x.contactId}`
              : null;
        return (
          <li key={x.id}>
            {page === null ? x.who : <a href={page}>{x.who}</a>}: {x.name}{' '}
            <span className="muted">
              ({x.kind}){' '}
              {what === 'start'
                ? m(x.before)
                : what === 'end'
                  ? m(x.after)
                  : `from ${m(x.before)} to ${m(x.after)}`}
              {what === 'new' && x.again ? ', back after a break' : ''}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
