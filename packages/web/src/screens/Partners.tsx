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
import { MoneyTabs } from './Money.js';

/** core's Partner and PartnerWork. */
interface Partner {
  id: string;
  name: string;
  status: 'invited' | 'asked' | 'waiting' | 'active' | 'stopped';
  supplierId: string | null;
  check: string | null;
  expiresAt: string | null;
  activeAt: string | null;
  stoppedBy: 'us' | 'them' | null;
  problem: string | null;
}
type State = 'new' | 'accepted' | 'declined' | 'cancelled';
interface Work {
  partners: Partner[];
  theirOrders: {
    id: string;
    partner: string;
    state: State;
    number: number;
    at: string;
    quoteId: string | null;
    orderId: string | null;
    totalCents: number | null;
    currency: string;
    lines: { name: string; quantity: number; unitCents: number }[];
  }[];
  ourOrders: {
    id: string;
    partner: string;
    state: State;
    at: string;
    purchaseOrderId: string;
    number: number;
    status: string;
    onTheWay: { name: string; quantity: number }[];
  }[];
}
type Can = (op: string) => boolean;
const STATES: Record<State, string> = {
  new: 'No answer yet',
  accepted: 'Accepted',
  declined: 'Declined',
  cancelled: 'Cancelled',
};

/** Orders and bills that go from one SAM to another, with no typing. */
export function Partners({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<Work>('partnerWork');
  return (
    <>
      <Header title="Firms with SAM" />
      <MoneyTabs current="firms-with-sam" can={can} />
      <p>
        When a supplier or customer also uses SAM, orders, deliveries and invoices can go straight
        from one to the other. Your purchase order becomes their draft sale, and their invoice
        becomes your bill to pay. Nobody types anything twice, and a person still says yes to each
        step. Both of you have to agree first, and either can stop at any time.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="firms" />
      ) : (
        <>
          <Arrived work={data} can={can} changed={reload} />
          <Firms partners={data.partners} can={can} changed={reload} />
          {can('invitePartner') ? <Connect changed={reload} /> : null}
          <OurOrders orders={data.ourOrders} />
        </>
      )}
    </>
  );
}

/** What waits for a person: their orders, and deliveries to count in. */
function Arrived({ work, can, changed }: { work: Work; can: Can; changed: () => void }) {
  const orders = work.theirOrders.filter((o) => o.state === 'new');
  const sent = work.ourOrders.filter((o) => o.onTheWay.length > 0);
  const answered = work.theirOrders.filter((o) => o.state !== 'new');
  if (work.theirOrders.length + sent.length === 0) return null;
  return (
    <Card title="Orders and deliveries">
      <ul className="list">
        {orders.map((o) => (
          <li key={o.id}>
            <strong>
              {o.partner} orders, number {o.number}
            </strong>
            <ul>
              {o.lines.map((l, i) => (
                <li key={i}>
                  {l.quantity} × {l.name}, {money(l.unitCents, o.currency)} each
                </li>
              ))}
            </ul>
            {o.totalCents === null ? (
              <p>The draft of this order was deleted.</p>
            ) : (
              <p>Together {money(o.totalCents, o.currency)}, with your tax.</p>
            )}
            {can('acceptPartnerOrder') ? (
              <div className="row">
                <ActionButton
                  primary
                  label={`Accept the order of ${o.partner}`}
                  run={() => call('acceptPartnerOrder', { id: o.id })}
                  done={changed}
                />
                <ActionButton
                  label="Say no"
                  confirm={`Tell ${o.partner} that you can’t deliver this?`}
                  run={() => call('declinePartnerOrder', { id: o.id })}
                  done={changed}
                />
                {o.quoteId === null ? null : <a href={`#/quotes/${o.quoteId}`}>Open the draft</a>}
              </div>
            ) : null}
          </li>
        ))}
        {sent.map((o) => (
          <li key={o.id}>
            <strong>
              {o.partner} sent goods for purchase order {o.number}
            </strong>
            <p>{o.onTheWay.map((l) => `${String(l.quantity)} × ${l.name}`).join(', ')}</p>
            {can('partnerDeliveryArrived') ? (
              <ActionButton
                primary
                label="It all arrived"
                run={() => call('partnerDeliveryArrived', { id: o.id })}
                done={changed}
              />
            ) : null}
          </li>
        ))}
        {answered.map((o) => (
          <li key={o.id} className="row between">
            <span>
              {o.partner}, order {o.number}, {day(o.at)}
            </span>
            <span className="row">
              {o.orderId === null ? null : <a href="#/sales-orders">Deliver and invoice it</a>}
              <Badge>{STATES[o.state]}</Badge>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Firms({ partners, can, changed }: { partners: Partner[]; can: Can; changed: () => void }) {
  if (partners.length === 0) return <Empty>You have not connected with another firm yet.</Empty>;
  const words = (p: Partner) =>
    ({
      invited: `They have not used your code yet. It works until ${day(p.expiresAt)}.`,
      asked: 'They used your code. Call them, and say yes if they see the same number.',
      waiting: 'They have to say yes too. Call them: they should see the same number.',
      active:
        p.supplierId === null
          ? `Connected since ${day(p.activeAt)}. Their orders come in here.`
          : `Connected since ${day(p.activeAt)}. Purchase orders you mark as ordered go to them by themselves.`,
      stopped: p.stoppedBy === 'them' ? 'They stopped it.' : 'You stopped it.',
    })[p.status];
  return (
    <Card title="Your firms">
      <ul className="list">
        {partners.map((p) => (
          <li key={p.id}>
            <div className="row between">
              <strong>{p.name}</strong>
              <Badge tone={p.status === 'active' ? 'good' : 'plain'}>
                {p.status === 'active'
                  ? 'connected'
                  : p.status === 'stopped'
                    ? 'stopped'
                    : 'not yet'}
              </Badge>
            </div>
            <p>{words(p)}</p>
            {p.check === null ? null : (
              <p>
                Number to compare: <strong>{p.check}</strong>
              </p>
            )}
            {p.problem === null ? null : (
              <p className="notice">{p.problem} SAM tries again every minute.</p>
            )}
            {can('stopPartner') && p.status !== 'stopped' ? (
              <div className="row">
                {p.status === 'asked' ? (
                  <ActionButton
                    primary
                    label={`Yes, connect with ${p.name}`}
                    run={() => call('acceptPartner', { id: p.id })}
                    done={changed}
                  />
                ) : null}
                <ActionButton
                  label={p.status === 'active' ? 'Stop' : 'No, take it back'}
                  confirm={`Stop the connection with ${p.name}? What you exchanged stays.`}
                  run={() => call('stopPartner', { id: p.id })}
                  done={changed}
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Connect({ changed }: { changed: () => void }) {
  const [side, setSide] = useState<'make' | 'use'>('make');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [from, setFrom] = useState<string | null>(null);
  const [supplier, setSupplier] = useState('');
  const [made, setMade] = useState<string | null>(null);
  const suppliers = useLoad<{ id: string; name: string }[]>('suppliers');
  const { busy, error, run } = useAction();
  const supplierId = supplier === '' ? null : supplier;
  const done = () => {
    setName('');
    setCode('');
    setFrom(null);
    setSupplier('');
    suppliers.reload();
    changed();
  };
  const submit = () =>
    run(async () => {
      if (side === 'make') {
        const r = await call<{ code: string }>('invitePartner', { firm: { name, supplierId } });
        setMade(r.code);
        done();
      } else if (from === null) {
        setFrom((await call<{ name: string }>('readPartnerCode', { code })).name);
      } else {
        await call('joinPartner', { firm: { code, supplierId } });
        done();
      }
    });
  return (
    <Card title="Connect with a firm">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Who starts">
          <select
            value={side}
            onChange={(e) => {
              setSide(e.target.value === 'use' ? 'use' : 'make');
              setMade(null);
            }}
          >
            <option value="make">I make a code for them</option>
            <option value="use">I got a code from them</option>
          </select>
        </Field>
        {side === 'make' ? (
          <Field label="Name of the firm">
            <input
              required
              maxLength={200}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
        ) : (
          <Field label="Their code">
            <input
              required
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setFrom(null);
              }}
            />
          </Field>
        )}
        <Field label="What you buy from them">
          <select
            value={supplier}
            onChange={(e) => {
              setSupplier(e.target.value);
            }}
          >
            <option value="">Nothing, they buy from us</option>
            <option value="new">We order from them: add them as a supplier</option>
            {(suppliers.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                We order from them: {s.name}
              </option>
            ))}
          </select>
        </Field>
        {from === null ? null : (
          <p className="wide">
            This code is from <strong>{from}</strong>. Is that who you expect?
          </p>
        )}
        <ErrorNote error={error} />
        <div className="wide">
          <button type="submit" className="primary" disabled={busy}>
            {side === 'make'
              ? 'Make the code'
              : from === null
                ? 'Look who it is from'
                : `Connect with ${from}`}
          </button>
        </div>
      </form>
      {made === null ? null : (
        <>
          <CopyBox label="Code for them, shown once" value={made} />
          <p className="muted">
            Send it only to them. It works once, for 7 days. In their SAM they open Money, Firms
            with SAM and choose “I got a code from them”.
          </p>
        </>
      )}
    </Card>
  );
}

function OurOrders({ orders }: { orders: Work['ourOrders'] }) {
  if (orders.length === 0) return null;
  return (
    <Card title="What you ordered this way">
      <ul className="list">
        {orders.map((o) => (
          <li key={o.id} className="row between">
            <span>
              <a href="#/purchase-orders">Purchase order {o.number}</a>, {o.partner}, {day(o.at)}
            </span>
            <Badge>{STATES[o.state]}</Badge>
          </li>
        ))}
      </ul>
    </Card>
  );
}
