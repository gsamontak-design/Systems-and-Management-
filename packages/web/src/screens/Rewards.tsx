import { useState } from 'react';
import { call, day, money } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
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
import { ContactPicker } from './Marketing.js';
import { MoneyTabs } from './Money.js';

type Can = (op: string) => boolean;

interface Settings {
  on: boolean;
  pointsPerUnit: number;
  centsPerPoint: number;
  expireMonths: number | null;
}
interface Loyalty {
  settings: Settings | null;
  people: { contactId: string; points: number; name: string }[];
  openPoints: number;
  openCents: number;
  currency: string;
}
interface Partner {
  id: string;
  contactId: string | null;
  name: string;
  code: string;
  reward: 'percent' | 'fixed';
  value: number;
  everySale: boolean;
  active: boolean;
  people: number;
  owed: { currency: string; cents: number }[];
}

const points = (n: number) => (Math.abs(n) === 1 ? `${String(n)} point` : `${String(n)} points`);
const owedText = (owed: Partner['owed']) =>
  owed.length === 0 ? 'Nothing' : owed.map((o) => money(o.cents, o.currency)).join(' + ');
const terms = (p: Pick<Partner, 'reward' | 'value' | 'everySale'>, currency: string) =>
  p.reward === 'percent'
    ? `${String(p.value)}% of ${p.everySale ? 'every sale' : 'the first sale'}`
    : `${money(Math.round(p.value * 100), currency)} for the first sale`;

/** Points for customers who buy, and rewards for people who bring customers. */
export function Rewards({ can, partnerId }: { can: Can; partnerId: string | undefined }) {
  const loyalty = useLoad<Loyalty>('loyalty');
  if (partnerId !== undefined) return <PartnerPage id={partnerId} can={can} />;
  return (
    <>
      <Header title="Rewards" />
      <MoneyTabs current="rewards" can={can} />
      <ErrorNote error={loyalty.error} />
      {loyalty.data === null ? (
        loyalty.error === null ? (
          <Loading what="rewards" />
        ) : null
      ) : (
        <>
          <PointsRules data={loyalty.data} can={can} saved={loyalty.reload} />
          {loyalty.data.people.length === 0 ? null : (
            <Card title="Points customers have">
              <p>
                {points(loyalty.data.openPoints)} still to use, worth{' '}
                {money(loyalty.data.openCents, loyalty.data.currency)}.
              </p>
              <ul className="list">
                {loyalty.data.people.map((p) => (
                  <li key={p.contactId}>
                    <a href={`#/contacts/${p.contactId}`}>{p.name}</a>: {points(p.points)}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Partners can={can} currency={loyalty.data.currency} />
        </>
      )}
    </>
  );
}

function PointsRules({ data, can, saved }: { data: Loyalty; can: Can; saved: () => void }) {
  const s = data.settings;
  const [editing, setEditing] = useState(false);
  const [per, setPer] = useState(String(s?.pointsPerUnit ?? 1));
  const [worth, setWorth] = useState(((s?.centsPerPoint ?? 1) / 100).toString());
  const [months, setMonths] = useState(String(s?.expireMonths ?? ''));
  const { busy, error, run } = useAction();
  const unit = money(100, data.currency);
  const save = (on: boolean) => {
    void run(() =>
      call('saveLoyalty', {
        settings: {
          on,
          pointsPerUnit: Number(per),
          centsPerPoint: Number((Number(worth) * 100).toFixed(4)),
          expireMonths: months.trim() === '' ? null : Number(months),
        },
      }),
    ).then((ok) => {
      if (!ok) return;
      setEditing(false);
      saved();
    });
  };
  return (
    <Card title="Loyalty points">
      {s?.on === true ? (
        <p>
          <Badge tone="good">On</Badge> Customers get {points(s.pointsPerUnit)} for every {unit}{' '}
          they pay. A point takes {(s.centsPerPoint / 100).toString()} {data.currency} off an
          invoice{' '}
          {s.expireMonths === null
            ? 'and never ends.'
            : `and ends after ${s.expireMonths === 1 ? '1 month' : `${String(s.expireMonths)} months`}.`}
        </p>
      ) : (
        <p>
          {s === null ? '' : 'Points are off. '}Give customers points when they pay an invoice. They
          use them as a discount on a later one, and points go back when you give money back.
        </p>
      )}
      {!can('saveLoyalty') ? null : !editing ? (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setEditing(true);
            }}
          >
            {s?.on === true ? 'Change the rules' : 'Set up points'}
          </button>
          {s?.on === true ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                save(false);
              }}
            >
              Turn off
            </button>
          ) : null}
        </div>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            save(true);
          }}
        >
          <Field label={`Points for every ${unit} paid`}>
            <input
              type="number"
              step="any"
              min="0"
              required
              value={per}
              onChange={(e) => {
                setPer(e.target.value);
              }}
            />
          </Field>
          <Field label={`What one point is worth (${data.currency})`}>
            <input
              type="number"
              step="any"
              min="0"
              required
              value={worth}
              onChange={(e) => {
                setWorth(e.target.value);
              }}
            />
          </Field>
          <Field label="Points end after (months, empty: never)">
            <input
              type="number"
              min="1"
              max="120"
              value={months}
              onChange={(e) => {
                setMonths(e.target.value);
              }}
            />
          </Field>
          <p className="muted small wide">
            Someone who pays {money(10_000, data.currency)} gets{' '}
            {points(Math.floor(100 * Number(per)))}, worth{' '}
            {money(Math.floor(Math.floor(100 * Number(per)) * Number(worth) * 100), data.currency)}.
            Only invoices paid from now on count.
          </p>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {s?.on === true ? 'Save' : 'Turn on'}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}

function Partners({ can, currency }: { can: Can; currency: string }) {
  const list = useLoad<Partner[]>('partners');
  const [adding, setAdding] = useState(false);
  return (
    <Card
      title="People who bring you customers"
      actions={
        can('createPartner') && !adding ? (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
            }}
          >
            Add someone
          </button>
        ) : null
      }
    >
      <p className="muted">
        Give a customer or a partner their own link. When a new person comes in through it and pays,
        SAM notes what you owe them. You pay them yourself.
      </p>
      <ErrorNote error={list.error} />
      {adding ? (
        <PartnerForm
          currency={currency}
          submit="Add"
          save={(partner) => call('createPartner', { partner })}
          done={() => {
            setAdding(false);
            list.reload();
          }}
          cancel={() => {
            setAdding(false);
          }}
        />
      ) : null}
      {list.data === null ? null : list.data.length === 0 ? (
        <Empty>Nobody yet.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Reward</th>
                <th>Brought in</th>
                <th>You owe</th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((p) => (
                <tr key={p.id}>
                  <td>
                    <a href={`#/rewards/${p.id}`}>{p.name}</a>{' '}
                    {p.active ? null : <Badge>Off</Badge>}
                  </td>
                  <td>{terms(p, currency)}</td>
                  <td>{p.people}</td>
                  <td>{owedText(p.owed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function PartnerForm({
  partner,
  currency,
  submit,
  save,
  done,
  cancel,
}: {
  partner?: Partner;
  currency: string;
  submit: string;
  save: (values: Record<string, unknown>) => Promise<unknown>;
  done: () => void;
  cancel: () => void;
}) {
  const [contactId, setContact] = useState('');
  const [kind, setKind] = useState(
    partner === undefined
      ? 'first'
      : partner.reward === 'fixed'
        ? 'fixed'
        : partner.everySale
          ? 'every'
          : 'first',
  );
  const [value, setValue] = useState(String(partner?.value ?? 10));
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          save({
            ...(partner === undefined ? { contactId } : {}),
            reward: kind === 'fixed' ? 'fixed' : 'percent',
            everySale: kind === 'every',
            value: Number(value),
          }),
        ).then((ok) => {
          if (ok) done();
        });
      }}
    >
      {partner === undefined ? (
        <ContactPicker value={contactId} onChange={setContact} label="Who" />
      ) : null}
      <Field label="They get">
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
          }}
        >
          <option value="first">A percentage of the first sale</option>
          <option value="every">A percentage of every sale</option>
          <option value="fixed">A fixed amount for the first sale</option>
        </select>
      </Field>
      <Field label={kind === 'fixed' ? `Amount (${currency})` : 'Percentage (without tax)'}>
        <input
          type="number"
          step="any"
          min="0"
          required
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="submit"
          className="primary"
          disabled={busy || (partner === undefined && contactId === '')}
        >
          {submit}
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface PartnerDetails {
  partner: Partner;
  people: { contactId: string; name: string; source: string; createdAt: string }[];
  rewards: {
    id: string;
    kind: 'earned' | 'taken_back' | 'paid_out';
    amountCents: number;
    currency: string;
    note: string | null;
    recordedBy: string | null;
    createdAt: string;
    invoiceId: string | null;
    invoice: string | null;
  }[];
}
const REWARD = {
  earned: 'Earned',
  taken_back: 'Taken back after a refund or credit note',
  paid_out: 'You paid them',
} as const;

function PartnerPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<PartnerDetails>('partner', { id });
  const loyalty = useLoad<Loyalty>('loyalty');
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState('');
  if (data.data === null || loyalty.data === null) {
    const error = data.error ?? loyalty.error;
    return error === null ? <Loading what="partner" /> : <ErrorNote error={error} />;
  }
  const { partner: p, people, rewards } = data.data;
  const { currency } = loyalty.data;
  return (
    <>
      <Header title={p.name}>
        <Badge tone={p.active ? 'good' : 'plain'}>{p.active ? 'On' : 'Off'}</Badge>
        {can('updatePartner') && p.contactId !== null ? (
          <>
            <button
              type="button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              Change the reward
            </button>
            <ActionButton
              label={p.active ? 'Turn off' : 'Turn on'}
              run={() => call('updatePartner', { id, patch: { active: !p.active } })}
              done={data.reload}
            />
          </>
        ) : null}
      </Header>
      <p>
        <a href="#/rewards">← Rewards</a> · {terms(p, currency)}
        {p.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${p.contactId}`}>Their page</a>
          </>
        )}
      </p>
      {editing ? (
        <Card title="Change the reward">
          <p className="muted">This counts for people they bring in from now on.</p>
          <PartnerForm
            partner={p}
            currency={currency}
            submit="Save"
            save={(patch) => call('updatePartner', { id, patch })}
            done={() => {
              setEditing(false);
              data.reload();
            }}
            cancel={() => {
              setEditing(false);
            }}
          />
        </Card>
      ) : null}
      {p.contactId === null ? null : <PartnerLink code={p.code} />}
      <Card title="People they brought in">
        {people.length === 0 ? (
          <Empty>Nobody yet.</Empty>
        ) : (
          <ul className="list">
            {people.map((x) => (
              <li key={x.contactId} className="row between">
                <span>
                  <a href={`#/contacts/${x.contactId}`}>{x.name}</a>{' '}
                  <span className="muted small">
                    {day(x.createdAt)} · {x.source}
                  </span>
                </span>
                {can('removeReferral') ? (
                  <ActionButton
                    label="Remove"
                    confirm={`Say that ${p.name} did not bring in ${x.name}?`}
                    run={() => call('removeReferral', { contactId: x.contactId })}
                    done={data.reload}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {can('addReferral') && p.active ? (
          <div className="row">
            <ContactPicker value={adding} onChange={setAdding} label="Add someone by hand" />
            {adding === '' ? null : (
              <ActionButton
                label="Add"
                run={() => call('addReferral', { partnerId: id, contactId: adding })}
                done={() => {
                  setAdding('');
                  data.reload();
                }}
              />
            )}
          </div>
        ) : null}
      </Card>
      <Card title="What you owe them">
        <p>
          <strong>{owedText(p.owed)}</strong>
          {p.owed.some((o) => o.cents < 0)
            ? ' (less than zero: they were paid for a sale that was undone, so it comes off the next reward)'
            : ''}
        </p>
        {rewards.length === 0 ? null : (
          <ul className="list">
            {rewards.map((r) => (
              <li key={r.id}>
                {day(r.createdAt)}: {REWARD[r.kind]}{' '}
                <strong>{money(Math.abs(r.amountCents), r.currency)}</strong>
                {r.invoiceId === null || r.invoice === null ? null : (
                  <>
                    {' '}
                    (<a href={`#/money/${r.invoiceId}`}>{r.invoice}</a>)
                  </>
                )}
                {r.note === null ? '' : ` · ${r.note}`}
                {r.kind === 'paid_out' && r.recordedBy !== null
                  ? ` · noted by ${r.recordedBy}`
                  : ''}
              </li>
            ))}
          </ul>
        )}
        {can('recordPayout')
          ? p.owed
              .filter((o) => o.cents > 0)
              .map((o) => (
                <Payout
                  key={`${o.currency} ${String(o.cents)}`}
                  id={id}
                  owed={o}
                  done={data.reload}
                />
              ))
          : null}
      </Card>
    </>
  );
}

function PartnerLink({ code }: { code: string }) {
  const pages =
    useLoad<{ title: string; url: string | null; published: boolean }[]>('landingPages');
  const live = (pages.data ?? []).filter((x) => x.published && x.url !== null);
  const [typed, setTyped] = useState('');
  const base = typed.trim() === '' ? (live[0]?.url ?? '') : typed.trim();
  let link = '';
  try {
    const url = new URL(base);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      url.searchParams.set('utm_source', code);
      url.searchParams.set('utm_medium', 'referral');
      url.searchParams.set('utm_content', code);
      link = url.toString();
    }
  } catch {
    // Not an address yet: no link to show.
  }
  return (
    <Card title="Their link">
      <p className="muted">
        A new person who opens this link and fills in the SAM form on that page counts for them. Use
        one of your landing pages.
      </p>
      <Field label="Page address">
        <input
          type="url"
          list="partner-pages"
          placeholder={live[0]?.url ?? 'https://'}
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
          }}
        />
      </Field>
      <datalist id="partner-pages">
        {live.map((x) => (
          <option key={x.url} value={x.url ?? ''}>
            {x.title}
          </option>
        ))}
      </datalist>
      {link === '' ? (
        <p className="muted small">
          Publish a landing page with a form first, or type its address.
        </p>
      ) : (
        <CopyBox label="Link to give them" value={link} />
      )}
    </Card>
  );
}

function Payout({
  id,
  owed,
  done,
}: {
  id: string;
  owed: { currency: string; cents: number };
  done: () => void;
}) {
  const [amount, setAmount] = useState((owed.cents / 100).toFixed(2));
  const [note, setNote] = useState('');
  return (
    <div className="row">
      <Field label={`Amount you paid them (${owed.currency})`}>
        <input
          type="number"
          step="any"
          min="0"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
          }}
        />
      </Field>
      <Field label="Note (optional)">
        <input
          placeholder="Bank transfer"
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
          }}
        />
      </Field>
      <ActionButton
        label="Note that you paid"
        run={() =>
          call('recordPayout', {
            id,
            payout: {
              amount: Number(amount),
              currency: owed.currency,
              ...(note.trim() === '' ? {} : { note }),
            },
          })
        }
        done={done}
      />
    </div>
  );
}

// ---------------------------------------------------------------- On other pages

interface ContactPoints {
  on: boolean;
  points: number;
  worthCents: number;
  currency: string;
  changes: {
    id: string;
    kind: 'earned' | 'taken_back' | 'spent' | 'returned' | 'expired' | 'adjusted';
    points: number;
    invoiceId: string | null;
    invoice: string | null;
    note: string | null;
    recordedBy: string | null;
    createdAt: string;
  }[];
}
const CHANGE = {
  earned: 'Earned',
  taken_back: 'Taken back after a refund or credit note',
  spent: 'Used',
  returned: 'Given back, the sale was undone',
  expired: 'Ended, too old',
  adjusted: 'Changed by hand',
} as const;

/** Someone's points, with every change. Hidden while there is no programme. */
export function PointsCard({ contactId, can }: { contactId: string; can: Can }) {
  const data = useLoad<ContactPoints>('contactPoints', { contactId });
  const [n, setN] = useState('');
  const [note, setNote] = useState('');
  const p = data.data;
  if (p === null || (!p.on && p.changes.length === 0)) return null;
  return (
    <Card title="Loyalty points">
      <p>
        <strong>{points(p.points)}</strong>
        {p.worthCents === 0 ? '' : `, worth ${money(p.worthCents, p.currency)}`}
        {p.on ? '' : ' (the points programme is off)'}
      </p>
      {p.points < 0 ? (
        <p className="muted small">
          Less than zero: they used points from a sale that was undone later.
        </p>
      ) : null}
      {p.changes.length === 0 ? null : (
        <details>
          <summary>Every change</summary>
          <ul className="list">
            {p.changes.map((c) => (
              <li key={c.id}>
                {day(c.createdAt)}: {CHANGE[c.kind]}{' '}
                <strong>
                  {c.points > 0 ? '+' : ''}
                  {c.points}
                </strong>
                {c.invoiceId === null || c.invoice === null ? null : (
                  <>
                    {' '}
                    (<a href={`#/money/${c.invoiceId}`}>{c.invoice}</a>)
                  </>
                )}
                {c.note === null ? '' : ` · ${c.note}`}
                {c.kind === 'adjusted' && c.recordedBy !== null ? ` · ${c.recordedBy}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
      {can('adjustPoints') ? (
        <details>
          <summary>Give or take points</summary>
          <div className="row">
            <Field label="Points (minus takes away)">
              <input
                type="number"
                step="1"
                value={n}
                onChange={(e) => {
                  setN(e.target.value);
                }}
              />
            </Field>
            <Field label="Why">
              <input
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                }}
              />
            </Field>
            <ActionButton
              label="Change points"
              run={() => call('adjustPoints', { contactId, change: { points: Number(n), note } })}
              done={() => {
                setN('');
                setNote('');
                data.reload();
              }}
            />
          </div>
        </details>
      ) : null}
    </Card>
  );
}

/** On an open invoice: the points this customer can use. */
export function InvoicePoints({
  invoiceId,
  can,
  done,
}: {
  invoiceId: string;
  can: Can;
  done: () => void;
}) {
  const data = useLoad<{
    has: number;
    most: number;
    centsPerPoint: number;
    currency: string;
  } | null>(can('spendPoints') ? 'invoicePoints' : null, { invoiceId });
  const [n, setN] = useState<string | null>(null);
  const p = data.data;
  if (p === null || p.most <= 0) return null;
  const using = n ?? String(p.most);
  return (
    <Card title="Use loyalty points">
      <p>
        This customer has {points(p.has)}. Up to {p.most} can be used here.
      </p>
      <div className="row">
        <Field label="Points to use">
          <input
            type="number"
            step="1"
            min="1"
            max={p.most}
            value={using}
            onChange={(e) => {
              setN(e.target.value);
            }}
          />
        </Field>
        <ActionButton
          label={`Take ${money(Math.floor(Number(using) * p.centsPerPoint), p.currency)} off`}
          run={() => call('spendPoints', { invoiceId, points: Number(using) })}
          done={done}
        />
      </div>
      <p className="muted small">SAM makes a credit note for it, so your books stay right.</p>
    </Card>
  );
}
