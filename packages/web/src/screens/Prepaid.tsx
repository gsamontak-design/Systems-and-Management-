import { useState } from 'react';
import { boxTime, call, day, money } from '../api.js';
import { ActionButton, CopyBox, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { MoneyTabs } from './Money.js';
import { RecordPicker } from './RecordPicker.js';

type Can = (op: string) => boolean;
interface Offer {
  id: string;
  kind: 'pack' | 'membership' | 'gift';
  name: string;
  priceCents: number;
  currency: string;
  visits: number;
  unit: 'week' | 'month' | 'year' | null;
  validDays: number | null;
  pageIds: string[];
  priceListId: string | null;
  formId: string | null;
  active: boolean;
  address: string | null;
}
interface Offers {
  currency: string;
  stripe: boolean;
  offers: Offer[];
}
interface Sold {
  saleId: string;
  kind: 'pack' | 'membership';
  name: string;
  visits: number;
  used: number;
  left: number;
  renewsOn: string | null;
  endsOn: string | null;
  status: 'active' | 'paused' | 'ended';
  recurringId: string | null;
  invoiceId: string | null;
  contactId: string;
  contactName: string;
}
interface GiftCard {
  id: string;
  code: string;
  cents: number;
  leftCents: number;
  currency: string;
  toName: string | null;
  toEmail: string | null;
  sendOn: string;
  sentAt: string | null;
  endsOn: string | null;
  stoppedAt: string | null;
}
const PAID = [
  { value: 'cash', label: 'Paid now, in cash' },
  { value: 'card', label: 'Paid now, by card' },
  { value: 'bank_transfer', label: 'Paid now, by bank transfer' },
  { value: 'other', label: 'Paid now, another way' },
];
const KIND = { pack: 'Pack of visits', membership: 'Membership', gift: 'Gift card' };

const priceOf = (o: Offer) =>
  money(o.priceCents, o.currency) + (o.unit === null ? '' : ` every ${o.unit}`);

/** Makes or changes one offer. */
function OfferForm({
  kind,
  initial,
  onDone,
  onCancel,
}: {
  kind: Offer['kind'];
  initial: Offer | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const pages = useLoad<{ id: string; title: string }[]>('bookingPages');
  const lists = useLoad<{ id: string; name: string }[]>('priceLists');
  const [ticked, setTicked] = useState(initial?.pageIds ?? []);
  const specs: FieldSpec[] = [
    { key: 'name', label: 'Name', required: true, placeholder: kind === 'gift' ? 'Gift card 50' : 'Five visits' }, // prettier-ignore
    { key: 'price', label: 'Price', type: 'number', required: true },
    ...(kind === 'gift'
      ? []
      : ([{ key: 'visits', label: kind === 'pack' ? 'Visits in it' : 'Visits in each period', type: 'number', required: true }] as FieldSpec[])), // prettier-ignore
    ...(kind === 'membership'
      ? ([
          {
            key: 'unit',
            label: 'Paid every',
            type: 'select',
            required: true,
            options: ['week', 'month', 'year'].map((u) => ({ value: u, label: u })),
          },
          {
            key: 'priceListId',
            label: 'Member prices',
            type: 'select',
            options: (lists.data ?? []).map((l) => ({ value: l.id, label: l.name })),
          },
        ] as FieldSpec[])
      : ([{ key: 'validDays', label: 'Works for (days; empty: for ever)', type: 'number' }] as FieldSpec[])), // prettier-ignore
  ];
  return (
    <>
      {kind === 'gift' || pages.data === null || pages.data.length === 0 ? null : (
        <fieldset>
          <legend>What it pays for (none ticked: every booking page)</legend>
          {pages.data.map((p) => (
            <label key={p.id} className="row">
              <input
                type="checkbox"
                checked={ticked.includes(p.id)}
                onChange={(e) => {
                  setTicked(
                    e.target.checked ? [...ticked, p.id] : ticked.filter((x) => x !== p.id),
                  );
                }}
              />
              {p.title}
            </label>
          ))}
        </fieldset>
      )}
      <SpecForm
        specs={specs}
        initial={{
          name: initial?.name ?? '',
          price: initial === null ? '' : String(initial.priceCents / 100),
          visits: initial === null ? '' : String(initial.visits),
          unit: initial?.unit ?? 'month',
          priceListId: initial?.priceListId ?? '',
          validDays: initial?.validDays == null ? '' : String(initial.validDays),
        }}
        submit="Save"
        onCancel={onCancel}
        onSubmit={async (v) => {
          await call('saveOffer', {
            ...(initial === null ? {} : { id: initial.id }),
            offer: { ...v, kind, pageIds: ticked, active: initial?.active ?? true },
          });
          onDone();
        }}
      />
    </>
  );
}

function OfferList({
  data,
  kinds,
  can,
  changed,
  empty,
}: {
  data: Offers;
  kinds: Offer['kind'][];
  can: Can;
  changed: () => void;
  empty: string;
}) {
  const [editing, setEditing] = useState<Offer | Offer['kind'] | null>(null);
  const shown = data.offers.filter((o) => kinds.includes(o.kind));
  return (
    <Card title="What you sell">
      {shown.length === 0 ? <Empty>{empty}</Empty> : null}
      <ul className="plain">
        {shown.map((o) => (
          <li key={o.id}>
            <div className="row between">
              <span>
                <strong>{o.name}</strong> {priceOf(o)}{' '}
                <span className="muted small">
                  {[
                    KIND[o.kind],
                    o.visits === 0 ? null : `${String(o.visits)} visit${o.visits === 1 ? '' : 's'}`,
                    o.validDays === null ? null : `works for ${String(o.validDays)} days`,
                  ]
                    .filter((x) => x !== null)
                    .join(' · ')}
                </span>{' '}
                {o.active ? null : <Badge>not sold any more</Badge>}
              </span>
              <span className="row">
                {can('sellOnline') && o.active && o.formId === null && data.stripe ? (
                  <ActionButton
                    label="Sell it online"
                    run={() => call('sellOnline', { id: o.id })}
                    done={changed}
                  />
                ) : null}
                {can('saveOffer') ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(o);
                      }}
                    >
                      Change
                    </button>
                    <ActionButton
                      label={o.active ? 'Stop selling' : 'Sell again'}
                      run={() =>
                        call('saveOffer', {
                          id: o.id,
                          offer: {
                            kind: o.kind,
                            name: o.name,
                            price: o.priceCents / 100,
                            visits: o.visits,
                            unit: o.unit,
                            validDays: o.validDays,
                            pageIds: o.pageIds,
                            priceListId: o.priceListId,
                            active: !o.active,
                          },
                        })
                      }
                      done={changed}
                    />
                  </>
                ) : null}
              </span>
            </div>
            {o.address === null || !o.active ? null : (
              <CopyBox label={`Page to buy ${o.name}`} value={o.address} />
            )}
          </li>
        ))}
      </ul>
      {can('saveOffer') && editing === null ? (
        <div className="row">
          {kinds.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setEditing(k);
              }}
            >
              New {KIND[k].toLowerCase()}
            </button>
          ))}
        </div>
      ) : null}
      {editing === null ? null : (
        <OfferForm
          key={typeof editing === 'string' ? editing : editing.id}
          kind={typeof editing === 'string' ? editing : editing.kind}
          initial={typeof editing === 'string' ? null : editing}
          onCancel={() => {
            setEditing(null);
          }}
          onDone={() => {
            setEditing(null);
            changed();
          }}
        />
      )}
      {data.stripe ? null : (
        <p className="muted small">
          To sell online, connect Stripe in <a href="#/settings">Settings</a>.
        </p>
      )}
    </Card>
  );
}

/** One pack or membership someone has, with what can be done to it. */
function SoldLine({
  s,
  can,
  changed,
  name,
}: {
  s: Sold;
  can: Can;
  changed: () => void;
  name: boolean;
}) {
  const act = (label: string, what: string, confirm?: string) => (
    <ActionButton
      label={label}
      {...(confirm === undefined ? {} : { confirm })}
      run={() => call('changeMembership', { id: s.saleId, what })}
      done={changed}
    />
  );
  return (
    <li className="row between">
      <span>
        {name ? <a href={`#/contacts/${s.contactId}`}>{s.contactName}</a> : null}{' '}
        <strong>{s.name}</strong>{' '}
        {s.visits === 0 ? null : (
          <>
            {s.left} of {s.visits} left{' '}
          </>
        )}
        {s.status === 'active' ? null : <Badge>{s.status}</Badge>}
        <div className="muted small">
          {[
            s.renewsOn === null || s.status !== 'active'
              ? null
              : `new visits on ${day(s.renewsOn)}`,
            s.endsOn === null ? null : `until ${day(s.endsOn)}`,
          ]
            .filter((x) => x !== null)
            .join(' · ')}
        </div>
      </span>
      <span className="row">
        {can('changeVisits') && s.status === 'active' && s.visits > 0 ? (
          <>
            {s.left === 0 ? null : (
              <ActionButton
                label="Take one off"
                run={() => call('changeVisits', { id: s.saleId, back: false })}
                done={changed}
              />
            )}
            {s.used === 0 ? null : (
              <ActionButton
                label="Give one back"
                run={() => call('changeVisits', { id: s.saleId, back: true })}
                done={changed}
              />
            )}
          </>
        ) : null}
        {!can('changeMembership') || s.recurringId === null || s.endsOn !== null ? null : (
          <>
            {s.status === 'paused' ? act('Go on', 'resume') : act('Pause', 'pause')}
            {act(
              'Stop',
              'stop',
              `Stop ${s.name} for ${s.contactName}? They keep what they paid for.`,
            )}
          </>
        )}
      </span>
    </li>
  );
}

function SellForm({
  offers,
  contactId,
  changed,
}: {
  offers: Offer[];
  contactId: string | null;
  changed: () => void;
}) {
  const [who, setWho] = useState('');
  const to = contactId ?? (who === '' ? null : who);
  return (
    <>
      {contactId === null ? (
        <div className="stack">
          <p className="muted small">Customer</p>
          <RecordPicker
            type="contact"
            label="Customer"
            value={who}
            onChange={(id) => {
              setWho(id);
            }}
          />
        </div>
      ) : null}
      <SpecForm
        specs={[
          {
            key: 'offerId',
            label: 'What',
            type: 'select',
            required: true,
            options: offers.map((o) => ({ value: o.id, label: `${o.name}, ${priceOf(o)}` })),
          },
          {
            key: 'paidBy',
            label: 'Payment (empty: send an invoice)',
            type: 'select',
            options: PAID,
          },
        ]}
        initial={{ offerId: offers[0]?.id ?? '' }}
        submit="Sell it"
        onSubmit={async (v) => {
          if (to === null) throw new Error('Choose the customer first.');
          await call('sellOffer', { sale: { contactId: to, ...v } });
          setWho('');
          changed();
        }}
      />
    </>
  );
}

export function PrepaidPage({ can }: { can: Can }) {
  const offers = useLoad<Offers>('offers');
  const sold = useLoad<Sold[]>('prepaid');
  const reload = () => {
    offers.reload();
    sold.reload();
  };
  const selling = offers.data?.offers.filter((o) => o.active && o.kind !== 'gift') ?? [];
  return (
    <>
      <Header title="Packs and memberships" />
      <MoneyTabs current="prepaid" can={can} />
      <ErrorNote error={offers.error ?? sold.error} />
      {offers.data === null ? (
        <Loading what="packs" />
      ) : (
        <OfferList
          data={offers.data}
          kinds={['pack', 'membership']}
          can={can}
          changed={reload}
          empty="Nothing yet. Sell five visits at one price, or a visit every month."
        />
      )}
      {can('sellOffer') && selling.length > 0 ? (
        <Card title="Sell one">
          <SellForm offers={selling} contactId={null} changed={reload} />
        </Card>
      ) : null}
      <Card title="Who has one">
        {sold.data === null || sold.data.length === 0 ? (
          <Empty>Nobody yet.</Empty>
        ) : (
          <ul className="plain">
            {sold.data.map((s) => (
              <SoldLine key={s.saleId} s={s} can={can} changed={sold.reload} name />
            ))}
          </ul>
        )}
        <p className="muted small">
          A booking takes one visit off by itself, and a cancelled one gives it back. A page that
          asks for a deposit takes none, so give members a page without one.
        </p>
      </Card>
    </>
  );
}

/** On a contact: what they have, and selling them more. */
export function PrepaidCard({ contactId, can }: { contactId: string; can: Can }) {
  const sold = useLoad<Sold[]>(can('prepaid') ? 'prepaid' : null, { contactId });
  const offers = useLoad<Offers>(can('sellOffer') ? 'offers' : null);
  const selling = offers.data?.offers.filter((o) => o.active && o.kind !== 'gift') ?? [];
  if ((sold.data ?? []).length === 0 && selling.length === 0) return null;
  return (
    <Card title="Packs and memberships">
      <ul className="plain">
        {(sold.data ?? []).map((s) => (
          <SoldLine key={s.saleId} s={s} can={can} changed={sold.reload} name={false} />
        ))}
      </ul>
      {selling.length === 0 ? null : (
        <details>
          <summary>Sell one</summary>
          <SellForm offers={selling} contactId={contactId} changed={sold.reload} />
        </details>
      )}
    </Card>
  );
}

export function GiftCards({ can }: { can: Can }) {
  const offers = useLoad<Offers>('offers');
  const all = useLoad<{ cards: GiftCard[]; owed: Record<string, number> }>('giftCards');
  const [who, setWho] = useState('');
  const [made, setMade] = useState<GiftCard | null>(null);
  const today = boxTime(new Date()).slice(0, 10);
  return (
    <>
      <Header title="Gift cards" />
      <MoneyTabs current="gift-cards" can={can} />
      <ErrorNote error={offers.error ?? all.error} />
      <Card title="Still to be used">
        <p>
          {Object.entries(all.data?.owed ?? {})
            .map(([c, cents]) => money(cents, c))
            .join(', ') || 'Nothing'}{' '}
          <span className="muted">
            is on open cards. You owe this to whoever holds them. It counts as income when a card is
            used, on the invoice it pays.
          </span>
        </p>
      </Card>
      {can('createGiftCard') ? (
        <Card title="Sell a gift card">
          <p className="muted small">Who buys it (optional)</p>
          <RecordPicker
            type="contact"
            label="Who buys it (optional)"
            value={who}
            onChange={(id) => {
              setWho(id);
            }}
          />
          <SpecForm
            key={made?.id ?? 'new'}
            specs={[
              { key: 'amount', label: `Amount (${offers.data?.currency ?? ''})`, type: 'number', required: true }, // prettier-ignore
              { key: 'toName', label: 'Who it is for' },
              { key: 'toEmail', label: 'Their email', type: 'email' },
              { key: 'sendOn', label: 'Send it on', type: 'date' },
              { key: 'endsOn', label: 'Works until (empty: for ever)', type: 'date' },
              { key: 'message', label: 'Message', type: 'textarea', wide: true },
            ]}
            submit="It is paid, make the card"
            onSubmit={async (v) => {
              const c = await call<GiftCard>('createGiftCard', {
                card: { ...v, contactId: who === '' ? null : who },
              });
              setMade(c);
              setWho('');
              all.reload();
            }}
          />
          {made === null ? null : (
            <p role="status">
              The code is <strong>{made.code}</strong>, for {money(made.cents, made.currency)}.
            </p>
          )}
          <p className="muted small">
            Many countries have rules on end dates. In the US a gift card must work for at least
            five years. Without an end date you are always right.
          </p>
        </Card>
      ) : null}
      {offers.data === null ? null : (
        <OfferList
          data={offers.data}
          kinds={['gift']}
          can={can}
          changed={offers.reload}
          empty="Make one for each amount you want to sell online."
        />
      )}
      <Card title="Cards">
        {all.data === null || all.data.cards.length === 0 ? (
          <Empty>No gift cards yet.</Empty>
        ) : (
          <ul className="plain">
            {all.data.cards.map((c) => (
              <li key={c.id} className="row between">
                <span>
                  <strong>{c.code}</strong> {money(c.leftCents, c.currency)} of{' '}
                  {money(c.cents, c.currency)} left{' '}
                  {c.stoppedAt === null ? null : <Badge tone="bad">stopped</Badge>}
                  {c.endsOn !== null && c.endsOn < today ? <Badge>ended</Badge> : null}
                  <div className="muted small">
                    {[
                      c.toName === null ? null : `for ${c.toName}`,
                      c.sentAt === null ? `goes out ${day(c.sendOn)}` : `sent ${day(c.sentAt)}`,
                      c.endsOn === null ? null : `until ${day(c.endsOn)}`,
                    ]
                      .filter((x) => x !== null)
                      .join(' · ')}
                  </div>
                </span>
                {can('stopGiftCard') ? (
                  <ActionButton
                    label={c.stoppedAt === null ? 'Stop' : 'Let it work again'}
                    run={() => call('stopGiftCard', { id: c.id, stopped: c.stoppedAt === null })}
                    done={all.reload}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** On an open invoice: pays it, or a part, with a gift card. */
export function GiftCardPay({ invoiceId, paid }: { invoiceId: string; paid: () => void }) {
  return (
    <details>
      <summary>Pay with a gift card</summary>
      <SpecForm
        specs={[{ key: 'code', label: 'Code on the card', required: true }]}
        submit="Use the card"
        onSubmit={async (v) => {
          await call('useGiftCard', { invoiceId, code: v.code });
          paid();
        }}
      />
    </details>
  );
}

/** A bank payment for this invoice that has not landed yet. */
export function PayOnWay({ invoiceId, can }: { invoiceId: string; can: Can }) {
  const all = useLoad<{ invoiceId: string; since: string }[]>(
    can('paymentsOnWay') ? 'paymentsOnWay' : null,
  );
  const mine = all.data?.find((x) => x.invoiceId === invoiceId);
  return mine === undefined ? null : (
    <p role="status">
      <Badge tone="warn">on its way</Badge> The customer paid from their bank on {day(mine.since)}.
      This can take some days.
    </p>
  );
}

interface PayWaysView {
  ways: { bank: boolean; later: boolean; laterFrom: number; tips: number[] } | null;
  currency: string;
  bank: boolean;
  stripe: boolean;
}
/** Bank payments, paying in parts and tips, on Stripe's page for an invoice. */
export function PayWaysCard({ can }: { can: Can }) {
  const load = useLoad<PayWaysView>(can('payWays') ? 'payWays' : null);
  const [saved, setSaved] = useState(false);
  const v = load.data;
  if (v?.stripe !== true) return null;
  const tips = v.ways?.tips ?? [];
  return (
    <Card title="Paying online, besides by card">
      <SpecForm
        specs={[
          ...(v.bank
            ? ([{ key: 'bank', label: 'From a bank account', type: 'checkbox' }] as const)
            : []),
          { key: 'later', label: 'In parts, with Klarna', type: 'checkbox' },
          { key: 'laterFrom', label: `In parts from (${v.currency})`, type: 'number' },
          {
            key: 'tips',
            label: 'Tips customers can add',
            type: 'select',
            options: [
              { value: '10,15,20', label: '10, 15 or 20 percent' },
              { value: '5,10,15', label: '5, 10 or 15 percent' },
            ],
          },
        ]}
        initial={{
          bank: v.ways?.bank ?? false,
          later: v.ways?.later ?? false,
          laterFrom: String(v.ways?.laterFrom ?? 100),
          tips: tips.join(','),
        }}
        submit="Save ways to pay"
        onSubmit={async (x) => {
          await call('savePayWays', {
            ways: {
              bank: x.bank === true,
              later: x.later === true,
              laterFrom: typeof x.laterFrom === 'number' ? x.laterFrom : 0,
              tips: typeof x.tips === 'string' ? x.tips.split(',').map(Number) : [],
            },
          });
          setSaved(true);
          load.reload();
        }}
      />
      {saved ? <p role="status">Saved. New card payment links use this.</p> : null}
      <p className="muted small">
        A bank payment takes some days, and SAM shows “on its way” until the money is there. With
        Klarna you get the whole amount at once and the customer pays Klarna in parts; Klarna costs
        you more than a card. Look up both prices on{' '}
        <a href="https://stripe.com/pricing/local-payment-methods" target="_blank" rel="noreferrer">
          Stripe’s price page
        </a>
        , and switch them on in Stripe too. A tip is kept apart from the invoice, for whoever did
        the visit.
      </p>
    </Card>
  );
}
