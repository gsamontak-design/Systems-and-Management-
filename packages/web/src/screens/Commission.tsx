import { useState } from 'react';
import { boxTime, call, day, downloadFrom, ownMoney } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { MoneyTabs } from './Money.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

/** As core's CommissionReport and CommissionRule. */
interface Report {
  currency: string;
  months: string[];
  people: { userId: string; name: string; byMonth: number[]; totalCents: number }[];
  lines: {
    userId: string;
    day: string;
    kind: 'won' | 'paid' | 'refund';
    dealId: string | null;
    invoiceId: string | null;
    label: string;
    rule: string;
    baseCents: number;
    cents: number;
  }[];
  unconverted: number;
}
interface Rule {
  id: string;
  name: string;
  userId: string | null;
  roleId: string | null;
  who: string;
  productId: string | null;
  productName: string | null;
  basis: 'won_deals' | 'paid_invoices';
  rateBp: number | null;
  fixedCents: number | null;
  tiers: { fromCents: number; rateBp: number }[];
  startsOn: string;
  endsOn: string | null;
}
interface Named {
  id: string;
  name: string;
}
interface Setup {
  rules: Rule[];
  viewers: string[];
  people: Named[];
  roles: Named[];
}

const KIND = { won: 'Deal won', paid: 'Invoice paid', refund: 'Refund' };
const BASIS = { won_deals: 'when a deal is won', paid_invoices: 'when an invoice is paid' };
const percent = (bp: number) => `${String(bp / 100)}%`;
const monthName = (m: string) =>
  new Date(`${m}-01T00:00:00`).toLocaleDateString(locale(), { month: 'short', year: 'numeric' });

export function Commission({ can }: { can: Can }) {
  const thisMonth = boxTime(new Date()).slice(0, 7);
  const [from, setFrom] = useState(`${thisMonth.slice(0, 4)}-01`);
  const [to, setTo] = useState(thisMonth);
  const [version, setVersion] = useState(0);
  const range = { from, to };
  const filled = from !== '' && to !== '';
  const one = useLoad<{ report: Report; everyone: boolean }>(filled ? 'commission' : null, range, [
    version,
  ]);
  const r = one.data?.report;
  return (
    <>
      <Header title="Commission">
        {r === undefined || !filled ? null : (
          <ActionButton
            label="Export"
            run={() => downloadFrom('commissionCsv', range, `commission ${from} to ${to}.csv`)}
          />
        )}
      </Header>
      <MoneyTabs current="commission" can={can} />
      <div className="row">
        <Field label="From month">
          <input
            type="month"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
            }}
          />
        </Field>
        <Field label="To month">
          <input
            type="month"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
            }}
          />
        </Field>
      </div>
      <ErrorNote error={one.error} />
      {r === undefined ? (
        one.error === null ? (
          <Loading what="commission" />
        ) : null
      ) : (
        <Results report={r} everyone={one.data?.everyone === true} />
      )}
      {can('commissionSetup') ? (
        <Rules
          can={can}
          changed={() => {
            setVersion((v) => v + 1);
          }}
        />
      ) : null}
    </>
  );
}

function Results({ report: r, everyone }: { report: Report; everyone: boolean }) {
  const amount = (cents: number) => ownMoney(cents, r.currency);
  const nameOf = (id: string) => r.people.find((p) => p.userId === id)?.name ?? '';
  return (
    <>
      {r.unconverted === 0 ? null : (
        <p className="warn">
          {r.unconverted} {r.unconverted === 1 ? 'sale is' : 'sales are'} not counted, because there
          is no exchange rate for {r.unconverted === 1 ? 'its' : 'their'} currency. Add one under
          Settings.
        </p>
      )}
      <Card title={everyone ? 'Per person' : 'Your commission'}>
        {r.people.length === 0 ? (
          <Empty>No commission in these months.</Empty>
        ) : (
          <div className="sideways">
            <table className="table">
              <thead>
                <tr>
                  <th>Person</th>
                  {r.months.map((m) => (
                    <th key={m}>{monthName(m)}</th>
                  ))}
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {r.people.map((p) => (
                  <tr key={p.userId}>
                    <td>{p.name}</td>
                    {p.byMonth.map((c, i) => (
                      <td key={r.months[i]}>{amount(c)}</td>
                    ))}
                    <td>
                      <strong>{amount(p.totalCents)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {r.lines.length === 0 ? null : (
        <Card title="Where it comes from">
          <div className="sideways">
            <table className="table">
              <thead>
                <tr>
                  <th>Day</th>
                  {everyone ? <th>Person</th> : null}
                  <th>For</th>
                  <th>Rule</th>
                  <th>Counted amount</th>
                  <th>Commission</th>
                </tr>
              </thead>
              <tbody>
                {r.lines.map((l, i) => (
                  <tr key={String(i)}>
                    <td>{day(l.day)}</td>
                    {everyone ? <td>{nameOf(l.userId)}</td> : null}
                    <td>
                      {KIND[l.kind]}:{' '}
                      {l.invoiceId !== null ? (
                        <a href={`#/money/${l.invoiceId}`}>{l.label}</a>
                      ) : l.dealId !== null ? (
                        <a href={`#/deals/${l.dealId}`}>{l.label}</a>
                      ) : (
                        l.label
                      )}
                    </td>
                    <td>{l.rule}</td>
                    <td>{amount(l.baseCents)}</td>
                    <td>{amount(l.cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

const pays = (r: Rule, currency: string) =>
  r.fixedCents !== null
    ? `${ownMoney(r.fixedCents, currency)} each time`
    : [
        percent(r.rateBp ?? 0),
        ...r.tiers.map((t) => `${percent(t.rateBp)} above ${ownMoney(t.fromCents, currency)}`),
      ].join(', ');

function Rules({ can, changed }: { can: Can; changed: () => void }) {
  const setup = useLoad<Setup>('commissionSetup');
  const products = useLoad<Named[]>('products');
  const settings = useLoad<{ defaultCurrency?: string }>('settings');
  const [open, setOpen] = useState<Rule | 'new' | null>(null);
  const currency = settings.data?.defaultCurrency ?? 'USD';
  const done = () => {
    setOpen(null);
    setup.reload();
    changed();
  };
  if (setup.data === null) return <ErrorNote error={setup.error} />;
  const s = setup.data;
  return (
    <>
      <Card
        title="Rules"
        actions={
          can('saveCommissionRule') ? (
            <button
              type="button"
              onClick={() => {
                setOpen('new');
              }}
            >
              New rule
            </button>
          ) : undefined
        }
      >
        {open === null ? null : (
          <RuleForm
            key={open === 'new' ? 'new' : open.id}
            rule={open === 'new' ? null : open}
            setup={s}
            products={products.data ?? []}
            currency={currency}
            done={done}
            cancel={() => {
              setOpen(null);
            }}
          />
        )}
        {s.rules.length === 0 ? (
          <Empty>No rules yet, so nobody earns commission. Add one to start.</Empty>
        ) : null}
        <ul className="list">
          {s.rules.map((r) => (
            <li key={r.id}>
              <strong>{r.name}</strong>: {r.who}, {pays(r, currency)} {BASIS[r.basis]}
              {r.productName === null ? '' : `, only for ${r.productName}`}. From {day(r.startsOn)}
              {r.endsOn === null ? '' : ` until ${day(r.endsOn)}`}.
              <div className="row">
                {can('saveCommissionRule') ? (
                  <button
                    type="button"
                    className="small"
                    aria-label={`Edit ${r.name}`}
                    onClick={() => {
                      setOpen(r);
                    }}
                  >
                    Edit
                  </button>
                ) : null}
                {can('deleteCommissionRule') ? (
                  <ActionButton
                    label={`Delete ${r.name}`}
                    confirm="Delete this rule? What it earned in past months goes away too. To stop it from a date, edit it and give it a last day."
                    run={() => call('deleteCommissionRule', { id: r.id })}
                    done={done}
                  />
                ) : null}
              </div>
            </li>
          ))}
        </ul>
        <details>
          <summary>How commission is worked out</summary>
          <ul>
            <li>On amounts before tax, in your home currency at the rate of that day.</li>
            <li>People who share a deal share its commission in the same way.</li>
            <li>An invoice without a deal counts for whoever looks after the customer.</li>
            <li>
              Each product line uses one rule: one for that product first, then one for the person,
              then their role, then everyone. If two are equal, the newest is used.
            </li>
            <li>
              Higher rates count only for the part above each amount, and start again each month.
            </li>
            <li>Each line is rounded to the nearest cent, and totals add up the lines.</li>
            <li>A refund takes its commission back in the month you pay it out.</li>
            <li>
              Changing a rule also changes past months. To keep them, give the old rule a last day
              and add a new one.
            </li>
          </ul>
        </details>
      </Card>
      {can('setCommissionViewers') ? <Viewers key={s.viewers.join()} setup={s} /> : null}
    </>
  );
}

function RuleForm({
  rule,
  setup,
  products,
  currency,
  done,
  cancel,
}: {
  rule: Rule | null;
  setup: Setup;
  products: Named[];
  currency: string;
  done: () => void;
  cancel: () => void;
}) {
  const [name, setName] = useState(rule?.name ?? '');
  const [who, setWho] = useState(
    rule?.userId != null
      ? `user ${rule.userId}`
      : rule?.roleId != null
        ? `role ${rule.roleId}`
        : '',
  );
  const [productId, setProductId] = useState(rule?.productId ?? '');
  const [basis, setBasis] = useState<Rule['basis']>(rule?.basis ?? 'won_deals');
  const [kind, setKind] = useState(rule?.fixedCents == null ? 'percent' : 'fixed');
  const [value, setValue] = useState(
    rule === null ? '' : String((rule.fixedCents ?? rule.rateBp ?? 0) / 100),
  );
  const [tiers, setTiers] = useState(
    (rule?.tiers ?? []).map((t) => ({
      from: String(t.fromCents / 100),
      percent: String(t.rateBp / 100),
    })),
  );
  const [startsOn, setStartsOn] = useState(
    rule?.startsOn ?? `${boxTime(new Date()).slice(0, 7)}-01`,
  );
  const [endsOn, setEndsOn] = useState(rule?.endsOn ?? '');
  const { busy, error, run } = useAction();
  const [group, id] = who.split(' ');
  return (
    <form
      className="form-grid"
      aria-label={rule === null ? 'New rule' : `Edit ${rule.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await call('saveCommissionRule', {
            ...(rule === null ? {} : { id: rule.id }),
            rule: {
              name,
              userId: group === 'user' ? id : null,
              roleId: group === 'role' ? id : null,
              productId: productId === '' ? null : productId,
              basis,
              percent: kind === 'percent' ? Number(value) : null,
              fixed: kind === 'fixed' ? Number(value) : null,
              tiers:
                kind === 'percent'
                  ? tiers.map((t) => ({ from: Number(t.from), percent: Number(t.percent) }))
                  : [],
              startsOn,
              endsOn: endsOn === '' ? null : endsOn,
            },
          });
          done();
        });
      }}
    >
      <Field label="Rule name">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="Who earns it">
        <select
          value={who}
          onChange={(e) => {
            setWho(e.target.value);
          }}
        >
          <option value="">Everyone</option>
          <optgroup label="A role">
            {setup.roles.map((r) => (
              <option key={r.id} value={`role ${r.id}`}>
                {r.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="One person">
            {setup.people.map((p) => (
              <option key={p.id} value={`user ${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
        </select>
      </Field>
      <Field label="Earned">
        <select
          value={basis}
          onChange={(e) => {
            setBasis(e.target.value as Rule['basis']);
          }}
        >
          <option value="won_deals">When a deal is won</option>
          <option value="paid_invoices">When an invoice is paid</option>
        </select>
      </Field>
      <Field label="Only for product">
        <select
          value={productId}
          onChange={(e) => {
            setProductId(e.target.value);
          }}
        >
          <option value="">All products</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Kind">
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
          }}
        >
          <option value="percent">A percentage</option>
          <option value="fixed">A fixed amount each time</option>
        </select>
      </Field>
      <Field label={kind === 'percent' ? 'Percentage' : `Amount (${currency})`}>
        <input
          type="number"
          min="0"
          max={kind === 'percent' ? '100' : undefined}
          step="0.01"
          required
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
      </Field>
      {kind === 'percent' ? (
        <div className="wide">
          {tiers.map((t, i) => {
            const n = String(i + 1);
            const set = (change: Partial<typeof t>) => {
              setTiers(tiers.map((x, at) => (at === i ? { ...x, ...change } : x)));
            };
            return (
              <div className="row" key={n}>
                <Field label={`Sales in a month above (${currency})`}>
                  <input
                    aria-label={`Higher rate ${n}: above`}
                    type="number"
                    min="0.01"
                    step="0.01"
                    required
                    value={t.from}
                    onChange={(e) => {
                      set({ from: e.target.value });
                    }}
                  />
                </Field>
                <Field label="Percentage for that part">
                  <input
                    aria-label={`Higher rate ${n}: percentage`}
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    required
                    value={t.percent}
                    onChange={(e) => {
                      set({ percent: e.target.value });
                    }}
                  />
                </Field>
                <button
                  type="button"
                  aria-label={`Remove higher rate ${n}`}
                  onClick={() => {
                    setTiers(tiers.filter((_, at) => at !== i));
                  }}
                >
                  Remove
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setTiers([...tiers, { from: '', percent: '' }]);
            }}
          >
            Add a higher rate
          </button>
        </div>
      ) : null}
      <Field label="First day">
        <input
          type="date"
          required
          value={startsOn}
          onChange={(e) => {
            setStartsOn(e.target.value);
          }}
        />
      </Field>
      <Field label="Last day (empty: no end)">
        <input
          type="date"
          value={endsOn}
          onChange={(e) => {
            setEndsOn(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save rule
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Viewers({ setup }: { setup: Setup }) {
  const [chosen, setChosen] = useState(setup.viewers);
  const { busy, error, run } = useAction();
  return (
    <Card title="Who sees everyone’s commission">
      <p className="muted">
        People see only their own. Whoever can change settings sees everyone’s, and so do the people
        you tick here.
      </p>
      {setup.people.map((p) => (
        <label key={p.id} className="check">
          <input
            type="checkbox"
            checked={chosen.includes(p.id)}
            disabled={busy}
            onChange={(e) => {
              const next = e.target.checked ? [...chosen, p.id] : chosen.filter((x) => x !== p.id);
              setChosen(next);
              void run(() => call('setCommissionViewers', { userIds: next })).then((ok) => {
                if (!ok) setChosen(chosen);
              });
            }}
          />
          {p.name}
        </label>
      ))}
      <ErrorNote error={error} />
    </Card>
  );
}
