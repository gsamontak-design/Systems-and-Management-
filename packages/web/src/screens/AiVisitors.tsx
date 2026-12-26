import { useState, type ReactNode } from 'react';
import { call, day, when } from '../api.js';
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
import { MarketingTabs } from './Marketing.js';

type Can = (op: string) => boolean;
interface Door {
  on: boolean;
  facts: boolean;
  booking: boolean;
  quote: boolean;
  lookup: boolean;
  support: boolean;
  perDay: number;
  about: string;
  phone: string;
  email: string;
  website: string;
  address: boolean;
  hours: boolean;
  prices: boolean;
  productIds: string[];
}
interface State {
  door: Door;
  relay: boolean;
  aiStopped: boolean;
  addresses: { facts: string; text: string; connect: string } | null;
  facts: { text: string; jsonLd: unknown } | null;
  products: { id: string; name: string }[];
  bookingPages: number;
}
interface Ask {
  id: string;
  kind: 'booking' | 'quote' | 'support';
  assistant: string;
  contactId: string | null;
  contactName: string | null;
  facts: { label: string; value: string }[];
  receivedAt: string;
}
interface Report {
  days: number;
  visits: { assistant: string; action: string; visits: number; lastDay: string }[];
  requests: {
    id: string;
    kind: 'booking' | 'quote' | 'support' | 'lookup';
    assistant: string;
    status: 'waiting' | 'approved' | 'declined' | 'answered' | 'expired';
    receivedAt: string;
    result: { type: 'booking' | 'deal' | 'ticket'; id: string } | null;
  }[];
}

type Rule = 'facts' | 'booking' | 'quote' | 'lookup' | 'support';
const RULES: { key: Rule; label: string; about: string }[] = [
  {
    key: 'facts',
    label: 'Read facts about us',
    about: 'Only the facts you tick below. Anybody can read them.',
  },
  {
    key: 'booking',
    label: 'See free times and ask for a booking',
    about:
      'The free times of your open booking pages. A request waits for your yes; the time is not kept meanwhile.',
  },
  {
    key: 'quote',
    label: 'Ask for a quote',
    about: 'You get what the customer needs. The assistant is told no price.',
  },
  {
    key: 'lookup',
    label: 'Look up an invoice or order',
    about:
      'Only after the customer passes on a one-time code SAM emails to the address on file. It then hears the number, state, amount and due date without asking you. It is never told who is a customer.',
  },
  {
    key: 'support',
    label: 'Read and write support requests',
    about: 'Only with the private link you emailed that customer. New messages wait for your yes.',
  },
];
const FACTS: { key: 'hours' | 'address' | 'prices'; label: string }[] = [
  { key: 'hours', label: 'Opening hours and closed days' },
  { key: 'address', label: 'Postal address' },
  { key: 'prices', label: 'Prices of the products ticked below' },
];
const KINDS = {
  booking: 'Booking',
  quote: 'Quote',
  support: 'Support',
  lookup: 'Look-up',
};
const STATES = {
  waiting: 'waiting',
  approved: 'you said yes',
  declined: 'you said no',
  answered: 'answered',
  expired: 'nobody finished it',
};
const ACTIONS: Record<string, string> = {
  read_facts: 'Read the facts page',
  get_business_facts: 'Read the facts',
  find_free_times: 'Looked for free times',
  ask_for_booking: 'Asked for a booking',
  ask_for_quote: 'Asked for a quote',
  ask_for_code: 'Asked for a one-time code',
  look_up: 'Gave a code to look something up',
  read_support_requests: 'Read support requests',
  write_support_request: 'Wrote to support',
  check_request: 'Checked for an answer',
};

function Tick({
  label,
  checked,
  change,
  disabled,
  children,
}: {
  label: string;
  checked: boolean;
  change: (on: boolean) => void;
  disabled: boolean;
  children?: ReactNode;
}) {
  return (
    <div style={{ marginBottom: 8 }}>
      <label className="check">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => {
            change(e.target.checked);
          }}
        />
        {label}
      </label>
      {children === undefined ? null : <div className="muted">{children}</div>}
    </div>
  );
}

function Rules({ state, can, saved }: { state: State; can: Can; saved: () => void }) {
  // Kept here until Save, so nothing opens by a single wrong click.
  const [door, setDoor] = useState(state.door);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const mine = can('saveAiDoor');
  const set = (change: Partial<Door>) => {
    setNote(null);
    setDoor({ ...door, ...change });
  };
  const box = (key: 'phone' | 'email' | 'website', label: string, type: string) => (
    <Field label={label}>
      <input
        type={type}
        value={door[key]}
        disabled={!mine}
        onChange={(e) => {
          set({ [key]: e.target.value });
        }}
      />
    </Field>
  );
  return (
    <Card title="What they may do">
      {mine ? null : <p className="muted">Only the owner can change this.</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await call<{ problem: string | null }>('saveAiDoor', { door });
            setNote(
              r.problem === null
                ? 'Saved.'
                : `Saved here, but your online relay does not know yet: ${r.problem} SAM keeps trying.`,
            );
            saved();
          });
        }}
      >
        <Tick
          label="Let customers’ AI assistants in"
          checked={door.on}
          disabled={!mine}
          change={(on) => {
            set({ on });
          }}
        />
        <h3>Allowed</h3>
        {RULES.map((r) => (
          <Tick
            key={r.key}
            label={r.label}
            checked={door[r.key]}
            disabled={!mine}
            change={(on) => {
              set({ [r.key]: on });
            }}
          >
            {r.about}
            {r.key === 'booking' && state.bookingPages === 0
              ? ' You have no open booking page.'
              : ''}
          </Tick>
        ))}
        <Field label="Most requests a day, from all assistants together">
          <input
            type="number"
            min={1}
            max={200}
            required
            value={door.perDay}
            disabled={!mine}
            onChange={(e) => {
              set({ perDay: Number(e.target.value) });
            }}
          />
        </Field>
        <h3>Facts to share</h3>
        <Field label="What you do, in a few sentences">
          <textarea
            rows={3}
            maxLength={2000}
            value={door.about}
            disabled={!mine}
            onChange={(e) => {
              set({ about: e.target.value });
            }}
          />
        </Field>
        {box('phone', 'Phone number to share', 'text')}
        {box('email', 'Email address to share', 'email')}
        {box('website', 'Website to share', 'url')}
        {FACTS.map((f) => (
          <Tick
            key={f.key}
            label={f.label}
            checked={door[f.key]}
            disabled={!mine}
            change={(on) => {
              set({ [f.key]: on });
            }}
          />
        ))}
        {state.products.length === 0 ? null : (
          <details>
            <summary>Products and services to share ({door.productIds.length} ticked)</summary>
            {state.products.map((p) => (
              <Tick
                key={p.id}
                label={p.name}
                checked={door.productIds.includes(p.id)}
                disabled={!mine}
                change={(on) => {
                  set({
                    productIds: on
                      ? [...door.productIds, p.id]
                      : door.productIds.filter((x) => x !== p.id),
                  });
                }}
              />
            ))}
          </details>
        )}
        {mine ? (
          <p>
            <button type="submit" className="primary" disabled={busy}>
              Save rules
            </button>
          </p>
        ) : null}
        <ErrorNote error={error} />
        {note === null ? null : <p role="status">{note}</p>}
      </form>
    </Card>
  );
}

function DoorCard({ state, can, changed }: { state: State; can: Can; changed: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const { door } = state;
  return (
    <Card title="The front door">
      <p>
        {door.on && !state.aiStopped ? (
          <Badge tone="warn">open</Badge>
        ) : (
          <Badge tone="good">closed</Badge>
        )}{' '}
        {door.on
          ? state.aiStopped
            ? 'It stays closed while all AI is switched off.'
            : `AI assistants may: ${RULES.filter((r) => door[r.key])
                .map((r) => r.label.toLowerCase())
                .join('; ')}.`
          : 'No AI assistant can see or ask for anything here.'}
      </p>
      <p className="muted">
        Some customers let an AI assistant such as ChatGPT or Claude find a business and arrange
        things for them. When you open this door, anyone on the internet can use what you allow,
        through your online relay. What they ask for becomes a request here, and a person decides.
        What they write never reaches SAM’s own AI.
      </p>
      {state.relay ? null : (
        <p>
          <Badge tone="warn">first</Badge> Connect your online relay in Settings. Assistants come in
          through it.
        </p>
      )}
      {door.on && can('closeAiDoor') ? (
        <ActionButton
          label="Close it now"
          run={async () => {
            const r = await call<{ problem: string | null }>('closeAiDoor');
            setNote(
              r.problem === null
                ? 'Closed.'
                : `Closed here: SAM refuses everything from now on. Your online relay does not know yet and may still show the facts: ${r.problem} SAM keeps trying.`,
            );
          }}
          done={changed}
        />
      ) : null}
      {note === null ? null : <p role="status">{note}</p>}
    </Card>
  );
}

function WaitingAsk({ ask, can, done }: { ask: Ask; can: Can; done: () => void }) {
  const [message, setMessage] = useState('');
  return (
    <li style={{ marginBottom: 16 }}>
      <strong>{KINDS[ask.kind]}</strong>{' '}
      <span className="muted">
        {when(ask.receivedAt)} · from an assistant that calls itself “{ask.assistant}”
      </span>
      {ask.contactId === null ? null : (
        <div>
          {ask.kind === 'support' ? 'Customer: ' : 'You know this address: '}
          <a href={`#/contacts/${ask.contactId}`}>{ask.contactName ?? 'contact'}</a>
        </div>
      )}
      <ul className="plain">
        {ask.facts.map((f) => (
          <li key={f.label} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            <span className="muted">{f.label}:</span> {f.value}
          </li>
        ))}
      </ul>
      {can('decideAssistantAsk') ? (
        <>
          <Field label="If you say no: a word of explanation (optional)">
            <input
              value={message}
              maxLength={500}
              onChange={(e) => {
                setMessage(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <ActionButton
              label={
                { booking: 'Yes, book it', quote: 'Yes, make a deal', support: 'Yes, take it in' }[
                  ask.kind
                ]
              }
              run={() => call('decideAssistantAsk', { id: ask.id, approve: true })}
              done={done}
            />
            <ActionButton
              label="Say no"
              run={() => call('decideAssistantAsk', { id: ask.id, approve: false, message })}
              done={done}
            />
          </div>
        </>
      ) : null}
    </li>
  );
}

const RESULTS = {
  booking: { path: () => '#/bookings', label: 'booking' },
  deal: { path: (id: string) => `#/deals/${id}`, label: 'deal' },
  ticket: { path: (id: string) => `#/tickets/${id}`, label: 'ticket' },
};

function ReportCard({ report }: { report: Report }) {
  return (
    <Card title={`Who came by in the last ${String(report.days)} days`}>
      <p className="muted">
        Names are what assistants call themselves, so they can be wrong. Counted by day, without
        whom it was for, and forgotten after 90 days.
      </p>
      {report.visits.length === 0 ? (
        <Empty>No assistant came by yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Assistant</th>
              <th>What it did</th>
              <th>Times</th>
              <th>Last day</th>
            </tr>
          </thead>
          <tbody>
            {report.visits.map((v) => (
              <tr key={`${v.assistant} ${v.action}`}>
                <td>{v.assistant}</td>
                <td>{ACTIONS[v.action] ?? 'Something else'}</td>
                <td>{v.visits}</td>
                <td>{day(v.lastDay)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report.requests.length === 0 ? null : (
        <>
          <h3>What came of it</h3>
          <ul className="plain">
            {report.requests.map((r) => (
              <li key={r.id}>
                {KINDS[r.kind]}, {when(r.receivedAt)}, {r.assistant}: {STATES[r.status]}
                {r.result === null ? null : (
                  <>
                    {' · '}
                    <a href={RESULTS[r.result.type].path(r.result.id)}>
                      {RESULTS[r.result.type].label}
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function FactsCard({ state }: { state: State }) {
  if (state.facts === null) return null;
  return (
    <Card title="The facts as assistants see them">
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{state.facts.text}</pre>
      {state.addresses === null ? null : (
        <>
          <CopyBox label="Page with these facts" value={state.addresses.facts} />
          <CopyBox label="The same as plain text (llms.txt)" value={state.addresses.text} />
          <CopyBox
            label="Address for assistants that can connect (MCP)"
            value={state.addresses.connect}
          />
        </>
      )}
      <CopyBox
        label="For your own website: structured data (schema.org)"
        value={`<script type="application/ld+json">${JSON.stringify(state.facts.jsonLd).replaceAll('<', '\\u003c')}</script>`}
      />
      <p className="muted">
        Being honest about these: assistants mostly read your own website, so link to the facts page
        from there and put the structured data in it. Structured data is an old, widely used
        standard. A file called llms.txt is only a proposal: we found no proof that assistants use
        it, and Google says it does not need one. An assistant only connects to the last address
        when its user adds it.
      </p>
    </Card>
  );
}

interface Reading {
  pages: { title: string; address: string; points: { ok: boolean; says: string }[] }[];
  hidden: string[];
}

/** Opens the public pages as an assistant would, and says what can be read there. */
function ReadingCard() {
  const [reading, setReading] = useState<Reading | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Can an AI find out how to book you?">
      <p className="muted">
        SAM opens your public pages the way an assistant does, without running anything, and tells
        you what it could read.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void run(async () => {
            setReading(await call<Reading>('aiReading'));
          });
        }}
      >
        {busy ? 'Reading…' : 'Read my pages now'}
      </button>
      <ErrorNote error={error} />
      {reading === null ? null : (
        <>
          {reading.pages.length === 0 ? (
            <Empty>There are no public pages yet. Connect your online relay in Settings.</Empty>
          ) : null}
          {reading.pages.map((p) => (
            <section key={p.address}>
              <h3>{p.title}</h3>
              <p className="muted small" style={{ overflowWrap: 'anywhere' }}>
                {p.address}
              </p>
              <ul className="plain">
                {p.points.map((x) => (
                  <li key={x.says} style={{ marginBottom: 6 }}>
                    <Badge tone={x.ok ? 'good' : 'warn'}>{x.ok ? 'can read' : 'cannot'}</Badge>{' '}
                    {x.says}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          <h3>What an AI cannot read there</h3>
          <ul>
            {reading.hidden.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </>
      )}
      <p className="muted">
        Readable pages help, but nobody can promise that Google, ChatGPT or another service shows
        your business or books for a customer: each decides that itself, and some only book through
        partners they picked. SAM is not one of those partners.
      </p>
    </Card>
  );
}

/** Customers' own AI assistants: what they may do, what they ask for, and who came by. */
export function AiVisitors({ can }: { can: Can }) {
  const state = useLoad<State>('aiDoor');
  const asks = useLoad<Ask[]>('assistantAsks');
  const report = useLoad<Report>('aiVisitReport');
  // A new form after closing, so it shows what is saved.
  const [version, setVersion] = useState(0);
  const again = () => {
    state.reload();
    report.reload();
  };
  return (
    <>
      <Header title="AI visitors" />
      <MarketingTabs current="ai-visitors" can={can} />
      <ErrorNote error={state.error ?? asks.error ?? report.error} />
      {state.data === null ? (
        <Loading what="front door" />
      ) : (
        <DoorCard
          state={state.data}
          can={can}
          changed={() => {
            again();
            setVersion(version + 1);
          }}
        />
      )}
      {asks.data === null ? null : (
        <Card title={`Waiting for your yes or no (${String(asks.data.length)})`}>
          {asks.data.length === 0 ? <Empty>Nothing is waiting.</Empty> : null}
          <ul className="plain">
            {asks.data.map((a) => (
              <WaitingAsk
                key={a.id}
                ask={a}
                can={can}
                done={() => {
                  asks.reload();
                  report.reload();
                }}
              />
            ))}
          </ul>
        </Card>
      )}
      {state.data === null ? null : (
        <>
          <Rules key={version} state={state.data} can={can} saved={again} />
          <FactsCard state={state.data} />
          <ReadingCard />
        </>
      )}
      {report.data === null ? null : <ReportCard report={report.data} />}
    </>
  );
}
