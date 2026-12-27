import { useState } from 'react';
import { call, ownMoney } from '../api.js';
import { ActionButton, CopyBox, SpecField, type FieldSpec } from '../kit.js';
import { qr } from '../qr.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { PayWaysCard } from './Prepaid.js';
import { MoneyTabs } from './Money.js';

type Can = (op: string) => boolean;

type Account = Record<
  'currency' | 'holder' | 'iban' | 'bic' | 'accountNumber' | 'branchCode' | 'bankName',
  string | null
>;
interface Details {
  banks: Account[];
  upi: { id: string; name: string } | null;
  paypal: string | null;
}
interface Outdated {
  id: string;
  label: string;
  name: string;
  email: string | null;
  sentOn: string;
  balanceCents: number;
  currency: string;
}
interface Loaded {
  details: Details;
  pagesOn: boolean;
  relayReady: boolean;
  outdated: Outdated[];
}

const ACCOUNT: (FieldSpec & { key: keyof Account })[] = [
  { key: 'currency', label: 'Currency', required: true, placeholder: 'EUR' },
  { key: 'holder', label: 'Name on the account', required: true },
  { key: 'iban', label: 'IBAN (if you have one)' },
  { key: 'bic', label: 'BIC (if you know it)' },
  { key: 'accountNumber', label: 'Account number (without an IBAN)' },
  { key: 'branchCode', label: 'Bank code (sort code, routing number or IFSC)' },
  { key: 'bankName', label: 'Name of the bank' },
];
const EMPTY: Account = {
  currency: '',
  holder: '',
  iban: '',
  bic: '',
  accountNumber: '',
  branchCode: '',
  bankName: '',
};

/** Where customers can pay to without a card. */
export function WaysToPay({ can }: { can: Can }) {
  const saved = useLoad<Loaded>('payDetails');
  const [note, setNote] = useState<string | null>(null);
  return (
    <>
      <Header title="Ways to pay" />
      <MoneyTabs current="ways-to-pay" can={can} />
      <PayWaysCard can={can} />
      <p>
        Your open invoices show how to pay straight into your own account, with a code to scan, no
        card fee. The bank may have its own charges. An invoice only counts as paid when you record
        the payment or read your bank’s file.
      </p>
      {note === null ? null : (
        <p className="good" role="status">
          {note}
        </p>
      )}
      {saved.error !== null ? <ErrorNote error={saved.error} /> : null}
      {saved.data === null ? (
        <Loading what="ways to pay" />
      ) : (
        <>
          {saved.data.outdated.length > 0 && can('tellPayChange') ? (
            <OldInvoices
              list={saved.data.outdated}
              done={(text) => {
                setNote(text);
                saved.reload();
              }}
            />
          ) : null}
          <DetailsForm
            key={JSON.stringify(saved.data.details)}
            initial={saved.data.details}
            done={(told) => {
              setNote(
                told === 0
                  ? 'Saved. Every owner and admin sees a notice in SAM.'
                  : `Saved. Every owner and admin sees a notice in SAM, and ${String(told)} got an email.`,
              );
              saved.reload();
            }}
          />
          <OnlinePages state={saved.data} can={can} done={saved.reload} />
        </>
      )}
    </>
  );
}

function DetailsForm({ initial, done }: { initial: Details; done: (told: number) => void }) {
  const [banks, setBanks] = useState(initial.banks);
  const [upi, setUpi] = useState(initial.upi ?? { id: '', name: '' });
  const [paypal, setPaypal] = useState(initial.paypal ?? '');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title="Your accounts">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await call<{ told: number }>('savePayDetails', {
              password,
              details: {
                banks,
                upi: upi.id === '' && upi.name === '' ? null : upi,
                paypal: paypal.trim() === '' ? null : paypal,
              },
            });
            done(r.told);
          });
        }}
      >
        {banks.length === 0 ? <Empty>No bank account yet.</Empty> : null}
        {banks.map((b, i) => (
          <fieldset key={i}>
            <legend>Bank account {i + 1}</legend>
            <div className="form-grid">
              {ACCOUNT.map((s) => (
                <SpecField
                  key={s.key}
                  spec={s}
                  value={b[s.key] ?? ''}
                  onChange={(v) => {
                    setBanks(banks.map((x, k) => (k === i ? { ...x, [s.key]: String(v) } : x)));
                  }}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                setBanks(banks.filter((_, k) => k !== i));
              }}
            >
              Remove account {i + 1}
            </button>
          </fieldset>
        ))}
        <p>
          <button
            type="button"
            onClick={() => {
              setBanks([...banks, EMPTY]);
            }}
          >
            Add a bank account
          </button>{' '}
          <span className="muted">
            One for each currency. A code to scan is shown for euro accounts in the European payment
            area.
          </span>
        </p>
        <div className="form-grid">
          <SpecField
            spec={{ key: 'upi', label: 'UPI ID, for invoices in Indian rupees', placeholder: 'name@bank' }} // prettier-ignore
            value={upi.id}
            onChange={(v) => {
              setUpi({ ...upi, id: String(v) });
            }}
          />
          <SpecField
            spec={{ key: 'upiName', label: 'Name shown with UPI' }}
            value={upi.name}
            onChange={(v) => {
              setUpi({ ...upi, name: String(v) });
            }}
          />
          <SpecField
            spec={{ key: 'paypal', label: 'PayPal.me name (PayPal may charge you a fee)' }}
            value={paypal}
            onChange={(v) => {
              setPaypal(String(v));
            }}
          />
          <Field label="Your SAM password, to save this">
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </Field>
        </div>
        <ErrorNote error={error} />
        <button type="submit" className="primary" disabled={busy}>
          Save the ways to pay
        </button>
      </form>
    </Card>
  );
}

function OldInvoices({ list, done }: { list: Outdated[]; done: (text: string) => void }) {
  const [off, setOff] = useState<string[]>([]);
  const chosen = list.filter((o) => !off.includes(o.id)).map((o) => o.id);
  return (
    <Card title="Customers who still have your old account">
      <p>These open invoices were sent before you changed it. You can email the new details.</p>
      <ul className="plain">
        {list.map((o) => (
          <li key={o.id}>
            <label>
              <input
                type="checkbox"
                checked={!off.includes(o.id)}
                onChange={(e) => {
                  setOff(e.target.checked ? off.filter((x) => x !== o.id) : [...off, o.id]);
                }}
              />{' '}
              {o.label}, {o.name}, {ownMoney(o.balanceCents, o.currency)}, sent {o.sentOn}
              {o.email === null ? ' (no email address)' : ''}
            </label>
          </li>
        ))}
      </ul>
      {chosen.length === 0 ? null : (
        <ActionButton
          label={`Email ${String(chosen.length)} ${chosen.length === 1 ? 'customer' : 'customers'}`}
          primary
          confirm="Send these customers your new payment details now?"
          run={async () => {
            const r = await call<{ sent: number; problems: string[] }>('tellPayChange', {
              invoiceIds: chosen,
            });
            done(
              `Sent to ${String(r.sent)}.${r.problems.length === 0 ? '' : ` Not sent: ${r.problems.join('; ')}`}`,
            );
          }}
        />
      )}
    </Card>
  );
}

function OnlinePages({ state, can, done }: { state: Loaded; can: Can; done: () => void }) {
  return (
    <Card title="“Is this really from you?”">
      <p>
        When this is on, each invoice and quote gets a code. Anyone who has the document can type
        the code on your online page and see that it is real: the number, date, amount, whether it
        is paid, and the last 4 characters of your account. It never shows the customer’s name. Each
        open invoice also gets its own page with the ways to pay.
      </p>
      <p>
        <strong>{state.pagesOn ? 'These pages are on.' : 'These pages are off.'}</strong>{' '}
        {state.pagesOn
          ? 'Switching them off takes them away as soon as SAM reaches your relay, normally at once.'
          : 'Nothing about your invoices is online for this.'}
      </p>
      {state.relayReady ? null : (
        <p className="muted">
          Your online relay is not connected, or is an older version without these pages. They start
          working after it is updated: see Settings &gt; Connections.
        </p>
      )}
      {can('setDocumentPages') ? (
        <ActionButton
          label={state.pagesOn ? 'Switch the pages off' : 'Switch the pages on'}
          run={() => call('setDocumentPages', { on: !state.pagesOn })}
          done={done}
        />
      ) : null}
    </Card>
  );
}

interface Way {
  kind: string;
  title: string;
  facts: [string, string][];
  note: string;
  code: string | null;
  codeHint: string | null;
  url: string | null;
}

export function CodeToScan({ text, label }: { text: string; label: string }) {
  const grid = qr(text);
  if (grid === null) return null;
  const size = grid.length + 8;
  return (
    <svg
      role="img"
      aria-label={label}
      width="200"
      height="200"
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      {grid.flatMap((row, y) =>
        row.map((on, x) =>
          on ? (
            <rect key={`${String(x)}-${String(y)}`} x={x + 4} y={y + 4} width="1" height="1" />
          ) : null,
        ),
      )}
    </svg>
  );
}

/** How the customer can pay this invoice, as they see it. */
export function InvoiceWays({ id, can }: { id: string; can: Can }) {
  const w = useLoad<{
    ways: Way[];
    page: string | null;
    check: { code: string; url: string } | null;
  }>('invoicePayWays', { id });
  if (w.error !== null) return <ErrorNote error={w.error} />;
  if (w.data === null) return null;
  if (w.data.ways.length === 0 && !can('payDetails')) return null;
  return (
    <Card title="How the customer can pay">
      {w.data.ways.length === 0 ? (
        <p>
          No bank details are shown on this invoice.{' '}
          <a href="#/ways-to-pay">Add your ways to pay</a>.
        </p>
      ) : (
        w.data.ways.map((x) => (
          <section key={x.kind}>
            <h3>{x.title}</h3>
            <p className="muted">{x.note}</p>
            <ul className="plain">
              {x.facts.map(([k, v]) => (
                <li key={k}>
                  {k}: <strong>{v}</strong>
                </li>
              ))}
            </ul>
            {x.code === null ? null : (
              <p>
                <CodeToScan text={x.code} label={x.codeHint ?? 'Code to scan'} />
                <br />
                <span className="muted">{x.codeHint}</span>
              </p>
            )}
            {x.url === null ? null : <CopyBox label={`${x.title} link`} value={x.url} />}
          </section>
        ))
      )}
      {w.data.page === null ? null : (
        <CopyBox label="Page to pay this invoice on" value={w.data.page} />
      )}
      {w.data.check === null ? null : (
        <CopyBox label={`Page to check it, code ${w.data.check.code}`} value={w.data.check.url} />
      )}
    </Card>
  );
}
