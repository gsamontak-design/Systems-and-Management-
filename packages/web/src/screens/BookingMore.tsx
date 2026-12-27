import { useState } from 'react';
import { boxTime, call, day, money, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface AddOn {
  name: string;
  minutes: number;
  price: number;
}
interface More {
  addOns: AddOn[];
  waiting: boolean;
  templateId: string | null;
  noShowCents: number | null;
  freeCancelHours: number;
}
interface Wait {
  id: string;
  name: string;
  email: string;
  day: string;
  part: 'any' | 'morning' | 'afternoon';
}
interface View {
  more: More;
  templates: { id: string; name: string }[];
  waits: Wait[];
  currency: string;
  stripe: boolean;
}
const PART = { any: 'any time', morning: 'morning', afternoon: 'afternoon' };

/** Services to add, the waiting list, a paper to sign and a fee: all of one booking page. */
export function BookingMoreCard({
  pageId,
  can,
  onChanged,
}: {
  pageId: string;
  can: Can;
  onChanged: () => void;
}) {
  const load = useLoad<View>('bookingMore', { pageId });
  const [rows, setRows] = useState<AddOn[] | null>(null);
  const { busy, error, run } = useAction();
  const v = load.data;
  if (v === null) return <ErrorNote error={load.error} />;
  const { more } = v;
  const save = async (change: Partial<More>) => {
    const m = { ...more, ...change };
    await call('saveBookingMore', {
      pageId,
      more: {
        addOns: m.addOns,
        waiting: m.waiting,
        templateId: m.templateId,
        noShowFee: m.noShowCents === null ? null : m.noShowCents / 100,
        freeCancelHours: m.freeCancelHours,
      },
    });
    load.reload();
    onChanged();
  };
  const list = rows ?? more.addOns;
  const change = (i: number, patch: Partial<AddOn>) => {
    setRows(list.map((a, k) => (k === i ? { ...a, ...patch } : a)));
  };
  const may = can('saveBookingMore');
  return (
    <>
      <Card title="Services to add">
        <p className="muted">
          Customers can add these to the same visit. SAM adds up the time and shows only times that
          are long enough. The same person does it all.
        </p>
        {list.map((a, i) => (
          <div key={i} className="row">
            <Field label="Service">
              <input
                value={a.name}
                maxLength={60}
                disabled={!may}
                onChange={(e) => {
                  change(i, { name: e.target.value });
                }}
              />
            </Field>
            <Field label="Extra minutes">
              <input
                type="number"
                min={0}
                max={240}
                value={a.minutes}
                disabled={!may}
                onChange={(e) => {
                  change(i, { minutes: Number(e.target.value) });
                }}
              />
            </Field>
            <Field label={`Price (${v.currency})`}>
              <input
                type="number"
                min={0}
                step="0.01"
                value={a.price}
                disabled={!may}
                onChange={(e) => {
                  change(i, { price: Number(e.target.value) });
                }}
              />
            </Field>
            {may ? (
              <button
                type="button"
                onClick={() => {
                  setRows(list.filter((_, k) => k !== i));
                }}
              >
                Take away
              </button>
            ) : null}
          </div>
        ))}
        {may ? (
          <div className="row">
            <button
              type="button"
              onClick={() => {
                setRows([...list, { name: '', minutes: 30, price: 0 }]);
              }}
            >
              Add a service
            </button>
            {rows === null ? null : (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    await save({ addOns: rows });
                    setRows(null);
                  });
                }}
              >
                Save services
              </button>
            )}
          </div>
        ) : null}
        <ErrorNote error={error} />
      </Card>
      <Card title="Waiting list">
        <p className="muted">
          {more.waiting
            ? 'People can ask for a day that is full. When a time comes free, SAM books the first in line and emails them.'
            : 'Off. When it is on, people can ask for a day that is full, and SAM books them when a time comes free.'}
        </p>
        {may ? (
          <ActionButton
            label={more.waiting ? 'Switch the waiting list off' : 'Switch the waiting list on'}
            run={() => save({ waiting: !more.waiting })}
          />
        ) : null}
        {v.waits.length === 0 ? null : (
          <ul className="plain">
            {v.waits.map((w) => (
              <li key={w.id} className="row between">
                <span>
                  <strong>{w.name}</strong> {day(w.day)}, {PART[w.part]}
                </span>
                {can('leaveWaitingList') ? (
                  <ActionButton
                    label="Take off the list"
                    run={() => call('leaveWaitingList', { id: w.id })}
                    done={load.reload}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {more.waiting && can('joinWaitingList') ? (
          <details>
            <summary>Put someone on the list</summary>
            <SpecForm
              specs={[
                { key: 'name', label: 'Name', required: true },
                { key: 'email', label: 'Email', type: 'email', required: true },
                { key: 'day', label: 'Day', type: 'date', required: true },
                {
                  key: 'part',
                  label: 'When',
                  type: 'select',
                  required: true,
                  options: Object.entries(PART).map(([value, label]) => ({ value, label })),
                },
              ]}
              initial={{ part: 'any', day: boxTime(new Date()).slice(0, 10) }}
              submit="Put on the list"
              onSubmit={async (x) => {
                await call('joinWaitingList', { wait: { page: pageId, ...x } });
                load.reload();
                onChanged();
              }}
            />
          </details>
        ) : null}
      </Card>
      <Card title="Before the visit">
        <SpecForm
          key={JSON.stringify(more)}
          specs={[
            {
              key: 'templateId',
              label: 'Paper to sign, such as a waiver',
              type: 'select',
              options: v.templates.map((t) => ({ value: t.id, label: t.name })),
            },
            { key: 'fee', label: `Fee for not coming (${v.currency})`, type: 'number' },
            {
              key: 'hours',
              label: 'Free to cancel until (hours before)',
              type: 'number',
              required: true,
            },
          ]}
          initial={{
            templateId: more.templateId ?? '',
            fee: more.noShowCents === null ? '' : String(more.noShowCents / 100),
            hours: String(more.freeCancelHours),
          }}
          submit="Save"
          onSubmit={(x) =>
            save({
              templateId: typeof x.templateId === 'string' ? x.templateId : null,
              noShowCents: typeof x.fee === 'number' ? Math.round(x.fee * 100) : null,
              freeCancelHours: Number(x.hours),
            })
          }
        />
        <p className="muted small">
          The paper goes out by email after booking, and SAM asks again until it is signed. Make
          papers under <a href="#/contracts-to-sign">Contracts to sign</a>. For a fee, customers
          save a card on Stripe’s page. SAM charges it only when you press the button yourself.
          {v.stripe ? '' : ' Connect Stripe first.'}
        </p>
      </Card>
    </>
  );
}

interface CardOf {
  bookingId: string;
  status: 'asked' | 'saved' | 'charging' | 'charged' | 'failed' | 'over';
  cents: number;
  currency: string;
  cardLabel: string | null;
  problem: string | null;
  invoiceId: string | null;
}
export interface BookingExtras {
  papers: Record<string, { contractId: string | null; signed: boolean }>;
  cards: CardOf[];
  recent: {
    id: string;
    title: string;
    name: string;
    startsAt: string;
    noShowAt: string | null;
  }[];
}
const CARD_WORDS: Record<CardOf['status'], [string, string]> = {
  asked: ['no card saved yet', 'warn'],
  saved: ['card saved', 'good'],
  charging: ['card is being charged', 'warn'],
  charged: ['fee charged', 'good'],
  failed: ['fee not paid', 'bad'],
  over: ['no card', 'plain'],
};

/** What is signed and which card there is, next to a booking. */
export function BookingBadges({ id, extras }: { id: string; extras: BookingExtras | null }) {
  const paper = extras?.papers[id];
  const card = extras?.cards.find((c) => c.bookingId === id);
  return (
    <>
      {paper === undefined ? null : (
        <Badge tone={paper.signed ? 'good' : 'warn'}>
          {paper.signed ? 'signed' : 'not signed'}
        </Badge>
      )}
      {card === undefined ? null : (
        <Badge tone={CARD_WORDS[card.status][1]}>
          {CARD_WORDS[card.status][0]}
          {card.problem === null ? '' : `: ${card.problem}`}
        </Badge>
      )}
    </>
  );
}

/** The last two weeks: who did not come, and the fee they agreed to. */
export function JustBeen({
  extras,
  can,
  changed,
}: {
  extras: BookingExtras | null;
  can: Can;
  changed: () => void;
}) {
  if (extras === null || !can('markNoShow')) return null;
  return (
    <Card title="Just been">
      {extras.recent.length === 0 ? (
        <Empty>No bookings in the last two weeks.</Empty>
      ) : (
        <ul className="plain">
          {extras.recent.slice(0, 30).map((b) => {
            const card = extras.cards.find((c) => c.bookingId === b.id);
            return (
              <li key={b.id} className="row between">
                <span>
                  {when(b.startsAt)} · {b.title} with {b.name}{' '}
                  {b.noShowAt === null ? null : <Badge tone="bad">did not come</Badge>}
                  <BookingBadges id={b.id} extras={extras} />
                  {card?.invoiceId == null ? null : (
                    <a href={`#/invoices/${card.invoiceId}`}>Invoice</a>
                  )}
                </span>
                <span className="row">
                  {card?.status === 'saved' && b.noShowAt !== null ? (
                    <ActionButton
                      label={`Charge ${money(card.cents, card.currency)}`}
                      confirm={`Charge ${money(card.cents, card.currency)} to the card of ${b.name} now? They get a receipt.`}
                      run={() => call('chargeNoShow', { id: b.id })}
                      done={changed}
                    />
                  ) : null}
                  {card?.status === 'charged' ? null : (
                    <ActionButton
                      label={b.noShowAt === null ? 'Did not come' : 'Came after all'}
                      run={() => call('markNoShow', { id: b.id, missed: b.noShowAt === null })}
                      done={changed}
                    />
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
