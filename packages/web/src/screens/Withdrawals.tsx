import { useState } from 'react';
import { call, day, when } from '../api.js';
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

type Can = (op: string) => boolean;
type Kind = 'booking' | 'order' | 'invoice';
interface Settings {
  kinds: Kind[];
  excluded: string;
  readAt: string | null;
  readBy: string | null;
}
interface Item {
  id: string;
  receipt: string;
  name: string;
  reference: string;
  email: string;
  statedAt: string;
  contactId: string | null;
  bookingId: string | null;
  shopOrderId: string | null;
  invoiceId: string | null;
  sale: string | null;
  soldOn: string | null;
  endsOn: string | null;
  receiptSentAt: string | null;
  receiptProblem: string | null;
  doneAt: string | null;
  doneBy: string | null;
}
interface Loaded {
  settings: Settings;
  url: string | null;
  relayReady: boolean;
  items: Item[];
}

const KINDS: [Kind, string][] = [
  ['booking', 'Bookings'],
  ['order', 'Orders from your online shop'],
  ['invoice', 'Other things bought from you online, such as places at events or quotes'],
];

/** "Withdraw from contract here": what came in, and the button for the website. */
export function Withdrawals({ can }: { can: Can }) {
  const all = useLoad<Loaded>('withdrawals');
  const d = all.data;
  return (
    <>
      <Header title="Withdrawals" />
      <MoneyTabs current="withdrawals" can={can} />
      <p>
        Since 19 June 2026, EU rules ask for a button to withdraw from contracts that consumers made
        online. Customers use it without a login. Each one gets a dated receipt, and you get a task.
      </p>
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="withdrawals" />
      ) : (
        <>
          <Card title="What came in">
            {d.items.length === 0 ? (
              <Empty>Nobody has withdrawn.</Empty>
            ) : (
              <ul className="plain">
                {d.items.map((w) => (
                  <li key={w.id}>
                    <strong>{w.name}</strong> withdraws from <strong>{w.reference}</strong>{' '}
                    {w.doneAt === null ? <Badge tone="warn">Open</Badge> : <Badge>Dealt with</Badge>}
                    <p className="muted">
                      Stated {when(w.statedAt)}, {w.email}. Receipt {w.receipt}:{' '}
                      {w.receiptSentAt !== null
                        ? `emailed ${when(w.receiptSentAt)}.`
                        : w.receiptProblem === null
                          ? 'the email goes out with the next round.'
                          : `not emailed yet (${w.receiptProblem}). SAM tries again.`}
                    </p>
                    <p>
                      {w.sale === null ? (
                        'SAM found no sale with this number and email address. Please look for it.'
                      ) : (
                        <>
                          {w.invoiceId === null ? w.sale : <a href={`#/money/${w.invoiceId}`}>{w.sale}</a>}
                          , sold {day(w.soldOn)}. 14 days after that is <strong>{day(w.endsOn)}</strong>. For goods the
                          days start at delivery, which can be later.
                        </>
                      )}
                    </p>
                    <div className="row">
                      {w.contactId === null ? null : (
                        <a href={`#/contacts/${w.contactId}`}>Open the customer</a>
                      )}
                      {can('setWithdrawalDone') ? (
                        <ActionButton
                          key={String(w.doneAt)}
                          label={w.doneAt === null ? 'Mark as dealt with' : 'Open it again'}
                          run={() => call('setWithdrawalDone', { id: w.id, done: w.doneAt === null })}
                          done={all.reload}
                        />
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="muted">
              SAM cancels nothing and pays nothing back by itself. You decide and do that.
            </p>
          </Card>
          {can('saveWithdrawSettings') ? <ButtonSettings data={d} saved={all.reload} /> : null}
        </>
      )}
    </>
  ); // prettier-ignore
}

function ButtonSettings({ data, saved }: { data: Loaded; saved: () => void }) {
  const [kinds, setKinds] = useState(data.settings.kinds);
  const [excluded, setExcluded] = useState(data.settings.excluded);
  const [read, setRead] = useState(data.settings.readAt !== null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const snippet =
    data.url === null
      ? null
      : `<a href="${data.url}" style="display:inline-block;padding:12px 18px;border:2px solid;border-radius:8px">Withdraw from contract here</a>`;
  return (
    <Card title="The button">
      <p>
        This opens one public page. Anyone with the address can fill in a name, a contract and an
        email address, and nothing else. They see nothing of yours except your business name, your
        email address and the words below. Untick everything and save to close it.
      </p>
      {data.relayReady ? null : (
        <p role="alert">
          Your online relay is not connected, or too old for this page. You can choose now; the page
          opens once the relay is updated.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setNote(null);
          void run(async () => {
            const r = await call<{ live: boolean }>('saveWithdrawSettings', {
              settings: { kinds, excluded, read },
            });
            setNote(
              r.live && data.relayReady
                ? 'Saved, and online.'
                : 'Saved. It goes online as soon as SAM reaches your relay.',
            );
            saved();
          });
        }}
      >
        <fieldset>
          <legend>Show it for</legend>
          {KINDS.map(([k, label]) => (
            <p key={k}>
              <label>
                <input
                  type="checkbox"
                  checked={kinds.includes(k)}
                  onChange={(e) => {
                    setKinds(e.target.checked ? [...kinds, k] : kinds.filter((x) => x !== k));
                  }}
                />{' '}
                {label}
              </label>
            </p>
          ))}
        </fieldset>
        <Field label="What is excluded, in words customers understand (may be empty)">
          <textarea
            rows={3}
            maxLength={1000}
            placeholder="things made to your measure; bookings for a fixed day, such as a tour"
            value={excluded}
            onChange={(e) => {
              setExcluded(e.target.value);
            }}
          />
        </Field>
        <p>
          <strong>Please read this.</strong> This is not legal advice, and using the button does not
          mean that you follow the law. Whether customers may withdraw, for how long, and what is
          excluded depends on what you sell and where. Things made to measure and leisure bookings
          for a fixed day are often excluded, but not always. Ask someone who knows the rules in
          your country, also about where the button must stand and what you must tell customers
          before they buy.
        </p>
        <p>
          <label>
            <input
              type="checkbox"
              checked={read}
              disabled={data.settings.readAt !== null}
              onChange={(e) => {
                setRead(e.target.checked);
              }}
            />{' '}
            I have read this
            {data.settings.readAt === null
              ? ''
              : ` (${data.settings.readBy ?? 'the owner'}, ${day(data.settings.readAt)})`}
          </label>
        </p>
        <ErrorNote error={error} />
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
        {note === null ? null : (
          <p className="good" role="status">
            {note}
          </p>
        )}
      </form>
      {snippet === null ? null : (
        <>
          <p>
            Your page:{' '}
            <a href={data.url ?? ''} style={{ overflowWrap: 'anywhere' }}>
              {data.url}
            </a>
            . SAM also puts it in the confirmation of each booking, when bookings are ticked. Put
            this button where customers find it easily on your website:
          </p>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            <code>{snippet}</code>
          </pre>
          <ActionButton
            label="Copy the button"
            run={() => navigator.clipboard.writeText(snippet)}
          />
        </>
      )}
    </Card>
  );
}

/** A mark on a record someone withdrew from. */
export function WithdrawnNote({
  of,
  can,
}: {
  of: { invoiceId: string } | { contactId: string };
  can: Can;
}) {
  const all = useLoad<Loaded>(can('withdrawals') ? 'withdrawals' : null);
  const mine = (all.data?.items ?? []).filter((w) =>
    'invoiceId' in of ? w.invoiceId === of.invoiceId : w.contactId === of.contactId,
  );
  if (mine.length === 0) return null;
  return (
    <Card title="Withdrawn">
      <ul className="plain">
        {mine.map((w) => (
          <li key={w.id}>
            {w.name} withdrew from {w.reference} on {day(w.statedAt)}
            {w.doneAt === null ? '' : ', dealt with'}. <a href="#/withdrawals">See withdrawals</a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The bookings customers withdrew from, for the list of bookings. */
export function useWithdrawnBookings(can: Can): Set<string | null> {
  const all = useLoad<Loaded>(can('withdrawals') ? 'withdrawals' : null);
  return new Set((all.data?.items ?? []).map((w) => w.bookingId));
}
