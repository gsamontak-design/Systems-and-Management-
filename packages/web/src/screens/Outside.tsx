import { useEffect, useState, type ReactNode } from 'react';
import { call, downloadFrom, when } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { qr } from '../qr.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SpeakGuide } from './SpeakGuide.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;
interface Door {
  door: 'network' | 'elsewhere' | 'phones' | 'ai';
  open: boolean;
  card: string | null;
  address: string | null;
  changes: boolean;
}
interface Doors {
  doors: Door[];
  status: {
    cards: { name: string; address: string }[];
    network: { addresses: string[]; fingerprint: string } | null;
    networkProblem: string | null;
    relay: string | null;
    relayProblem: string | null;
  } | null;
}
interface Mine {
  phonesOn: boolean;
  aiOn: boolean;
  phoneAddress: string | null;
  aiAddress: string | null;
  phones: {
    id: string;
    name: string;
    userName: string;
    createdAt: string;
    lastSeenAt: string | null;
    cutOffAt: string | null;
    cutOffWhy: string | null;
  }[];
  sessions: {
    id: string;
    userName: string;
    door: 'network' | 'elsewhere';
    address: string;
    browser: string;
    lastSeenAt: string;
  }[];
  aiApps: {
    id: string;
    name: string;
    userName: string;
    mayAskChanges: boolean;
    endsAt: string;
    lastUsedAt: string | null;
    cutOffAt: string | null;
  }[];
}

const save = (door: Door['door'], settings: object = {}) =>
  call('openOutsideDoor', { door, settings });

/** One way in: whether it is open, what it opens and to whom, and how to close it. */
function Way({
  title,
  name,
  door,
  reload,
  confirm,
  settings,
  ready = true,
  problem,
  children,
}: {
  title: string;
  /** After "Open" and "Close", e.g. "the way in for phones". */
  name: string;
  door: Door;
  reload: () => void;
  confirm: string;
  settings?: object;
  ready?: boolean;
  problem?: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <Card title={title}>
      <p>
        <Badge tone={door.open ? 'warn' : 'plain'}>{door.open ? 'Open' : 'Closed'}</Badge>
      </p>
      {children}
      {door.open && problem != null ? (
        <p className="notice" role="status">
          {problem}
        </p>
      ) : null}
      {door.open ? (
        <ActionButton
          label={`Close ${name}`}
          run={() => call('closeOutsideDoor', { door: door.door })}
          done={reload}
        />
      ) : ready ? (
        <ActionButton
          primary
          label={`Open ${name}`}
          confirm={confirm}
          run={() => save(door.door, settings)}
          done={reload}
        />
      ) : null}
    </Card>
  );
}

function OwnersPart({ reloadMine }: { reloadMine: () => void }) {
  const doors = useLoad<Doors>('outsideDoors');
  const [card, setCard] = useState('');
  const [address, setAddress] = useState<string | null>(null);
  const [changes, setChanges] = useState(false);
  if (doors.data === null) return <ErrorNote error={doors.error} />;
  const { status } = doors.data;
  const byName = Object.fromEntries(doors.data.doors.map((d) => [d.door, d]));
  const { network, elsewhere, phones, ai } = byName as Record<Door['door'], Door>;
  const cards = status?.cards ?? [];
  const chosen = card === '' ? (cards[0]?.name ?? '') : card;
  const typed = address ?? elsewhere.address ?? '';
  const reload = () => {
    doors.reload();
    reloadMine();
  };
  const open = doors.data.doors.some((d) => d.open);
  return (
    <>
      <Card title="Ways into SAM from outside this computer">
        <p>
          {open
            ? 'Some are open. Everyone still signs in as themselves and can do only what they may do here.'
            : 'All are closed. SAM can only be used on this computer.'}
        </p>
        <p className="muted">
          Open one only if you need it. Only the owner can. You can close it here at any moment, and
          whoever came in that way is out at once.
        </p>
        <p className="muted">
          Phones and online AI apps use your website relay all day, which takes most of what
          Cloudflare gives free. That is fine for one business on the relay. With a second one doing
          the same it runs out, and then the whole relay, forms too, stops until midnight UTC.
        </p>
        {open ? (
          <ActionButton
            primary
            label="Close everything now"
            run={() => call('closeOutsideDoor', { door: 'all' })}
            done={reload}
          />
        ) : null}
      </Card>
      <Way
        title="Other computers on the same network"
        name="your network"
        door={network}
        reload={reload}
        problem={status?.networkProblem}
        ready={chosen !== ''}
        settings={{ card: chosen }}
        confirm="Let other computers on this network open SAM? They still need a sign-in with two-step sign-in."
      >
        <p>
          Your team opens SAM in a browser on their own computers, at home or in the office. The
          connection is encrypted. Each person needs two-step sign-in, which they turn on at this
          computer first. This computer must be on. Don’t open this on a public network, such as in
          a café.
        </p>
        {network.open || cards.length === 0 ? null : (
          <Field label="Network">
            <select
              value={chosen}
              onChange={(e) => {
                setCard(e.target.value);
              }}
            >
              {cards.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.address})
                </option>
              ))}
            </select>
          </Field>
        )}
        {!network.open && cards.length === 0 ? (
          <p className="muted">This computer is not on a private network now.</p>
        ) : null}
        {status?.network == null ? null : (
          <>
            {status.network.addresses.map((a, i) => (
              <CopyBox key={a} label={i === 0 ? 'Address' : 'Or, if that is not found'} value={a} />
            ))}
            <p>
              The first time, the browser warns that it doesn’t know this address. That is expected,
              as no outside company vouches for it. Look at the certificate in the browser and go on
              only if its SHA-256 fingerprint is this one:
            </p>
            <p>
              <code className="wrap-anywhere">{status.network.fingerprint}</code>
            </p>
          </>
        )}
      </Way>
      <Way
        title="From elsewhere"
        name="the way in from elsewhere"
        door={elsewhere}
        reload={reload}
        ready={typed.trim() !== ''}
        settings={{ address: typed }}
        confirm="Let people open SAM at this address from anywhere? They still need a sign-in with two-step sign-in."
      >
        <p>
          SAM never opens your router. You set up a secure way to this computer yourself, and tell
          SAM its address. Everyone needs two-step sign-in.
        </p>
        <details>
          <summary>Which way should I choose?</summary>
          <dl className="details">
            <dt>Tailscale</dt>
            <dd>
              A private network for your own devices only, so strangers never reach SAM’s sign-in
              page. Each device needs its app. Its free plan is for private use only. A business
              needs a paid plan; it was $8 for each user a month in December 2026. Install it here
              and on the other computer, turn on HTTPS in its settings, and run{' '}
              <code>tailscale serve --bg 4100</code> on this computer. It shows the address to type
              below.
            </dd>
            <dt>Cloudflare Tunnel</dt>
            <dd>
              Works in any browser without an app, but anyone can see the sign-in page, and
              Cloudflare can read what passes. You need a web address of your own at Cloudflare. In
              its dashboard make a tunnel to <code>http://127.0.0.1:4100</code>. Put its own sign-in
              (Access) in front if you can. Look up its price first.
            </dd>
            <dt>Your own server</dt>
            <dd>
              For those who run one: install SAM there with Caddy in front. The file
              docs/install-on-a-server.md, which comes with SAM’s program code, says how.
            </dd>
          </dl>
          <p className="muted">
            If SAM’s address on this computer ends in another number than 4100, use that number.
          </p>
        </details>
        {elsewhere.open ? (
          <CopyBox label="Address" value={elsewhere.address ?? ''} />
        ) : (
          <Field label="The address you set up">
            <input
              type="url"
              placeholder="https://sam.example.com"
              value={typed}
              onChange={(e) => {
                setAddress(e.target.value);
              }}
            />
          </Field>
        )}
      </Way>
      <Way
        title="Phones"
        name="the way in for phones"
        door={phones}
        reload={reload}
        problem={status?.relayProblem}
        ready={status?.relay != null}
        confirm="Let your team connect their phones? Messages pass through your online relay, sealed so that it can’t read them."
      >
        <p>
          Everyone in your team can connect their own phone and see today’s work, contacts and
          approvals. It goes through your online relay, sealed between the phone and this computer,
          so the relay can’t read it. No customer details stay on the phone. This computer must be
          on.
        </p>
        <p className="muted">
          The page on the phone does come from the relay. So whoever can change the relay’s program
          could change that page. Keep your Cloudflare sign-in safe.
        </p>
      </Way>
      <Way
        title="Claude, ChatGPT and other online AI"
        name="the way in for online AI"
        door={ai}
        reload={reload}
        problem={status?.relayProblem}
        ready={status?.relay != null}
        settings={{ changes }}
        confirm="Let your team connect online AI apps? What such an app asks and what SAM answers can be read by its company, and passes through your online relay."
      >
        <p>
          Your team can use SAM inside an online AI app. It sees what the person who connects it may
          see, without the numbers and fields you marked as private.
        </p>
        <p className="notice">
          This is less private than the rest of SAM. What the app asks and what SAM answers, such as
          customers’ names and notes, passes through your online relay and is read by the company
          behind the app.
        </p>
        {ai.open ? (
          <p>
            {ai.changes
              ? 'Apps may ask for changes. Each change waits under Approvals.'
              : 'Apps may only read.'}
          </p>
        ) : (
          <p>
            <label className="check">
              <input
                type="checkbox"
                checked={changes}
                onChange={(e) => {
                  setChanges(e.target.checked);
                }}
              />
              Apps may also ask for changes, which then wait under Approvals
            </label>
          </p>
        )}
        <SpeakGuide />
      </Way>
      {status?.relay == null ? (
        <p className="muted">
          Phones and online AI need your online relay. Connect it under{' '}
          <a href="#/settings">Business and connections</a>.
        </p>
      ) : null}
    </>
  );
}

function Picture({ of }: { of: string }) {
  const rows = qr(of);
  if (rows === null) return null;
  const size = rows.length + 8;
  return (
    <svg
      className="qr"
      role="img"
      aria-label="The address as a code for your phone’s camera"
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      width="200"
      height="200"
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path
        fill="#000"
        d={rows
          .flatMap((row, y) =>
            row.map((dark, x) => (dark ? `M${String(x + 4)} ${String(y + 4)}h1v1h-1z` : '')),
          )
          .join('')}
      />
    </svg>
  );
}

type PairState = 'waiting' | 'paired' | 'over';

function Pairing({ address, done }: { address: string; done: () => void }) {
  const [now, setNow] = useState<{ id: string; code: string; until: string } | null>(null);
  const [state, setState] = useState<PairState>('waiting');
  const { busy, error, run } = useAction();
  const id = now?.id;
  useEffect(() => {
    if (id === undefined || state !== 'waiting') return;
    const timer = setInterval(() => {
      call<{ state: PairState }>('phonePairing', { id })
        .then((r) => {
          setState(r.state);
          if (r.state === 'paired') done();
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      clearInterval(timer);
    };
  }, [id, state, done]);
  const start = () =>
    void run(async () => {
      setNow(await call('startPhonePairing'));
      setState('waiting');
    });
  if (now === null || state === 'over') {
    return (
      <>
        {state === 'over' ? <p role="status">That code is over. Make a new one.</p> : null}
        <ErrorNote error={error} />
        <button type="button" className="primary" disabled={busy} onClick={start}>
          Connect my phone
        </button>
      </>
    );
  }
  if (state === 'paired') {
    return <p role="status">Your phone is connected. Choose a PIN on it now.</p>;
  }
  return (
    <>
      <ol>
        <li>
          Point your phone’s camera at this picture, or type the address on the phone.
          <br />
          <Picture of={address} />
          <CopyBox label="Address for your phone" value={address} />
        </li>
        <li>On an iPhone, add the page to your Home Screen now if you want notifications.</li>
        <li>
          Type this code on the phone. It works once, until {when(now.until)}. Give it to nobody.
          <p>
            <strong className="code-big">{now.code}</strong>
          </p>
        </li>
      </ol>
      <p role="status" className="muted">
        Waiting for your phone…
      </p>
    </>
  );
}

function PhonesCard({ mine, can, reload }: { mine: Mine; can: Can; reload: () => void }) {
  return (
    <Card title="Connected phones">
      {mine.phoneAddress === null ? (
        <p className="muted">Phones are switched off.</p>
      ) : can('startPhonePairing') ? (
        <Pairing address={`${mine.phoneAddress}/`} done={reload} />
      ) : null}
      {mine.phones.length === 0 ? <Empty>No phone is connected.</Empty> : null}
      <ul className="list">
        {mine.phones.map((p) => (
          <li key={p.id} className="row between">
            <span>
              <strong>{p.name}</strong> of {p.userName}
              <br />
              <span className="muted small">
                {p.cutOffAt === null
                  ? `Connected ${when(p.createdAt)}, last used ${p.lastSeenAt === null ? 'never' : when(p.lastSeenAt)}`
                  : `Cut off ${when(p.cutOffAt)}: ${p.cutOffWhy ?? ''}`}
              </span>
            </span>
            {p.cutOffAt === null && can('cutOffPhone') ? (
              <ActionButton
                label={`Cut off ${p.name}`}
                confirm={`Cut off “${p.name}”? It stops working at once and must be connected again.`}
                run={() => call('cutOffPhone', { id: p.id })}
                done={reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ComputersCard({ mine, can, reload }: { mine: Mine; can: Can; reload: () => void }) {
  if (mine.sessions.length === 0) return null;
  return (
    <Card title="Signed in from other computers">
      <ul className="list">
        {mine.sessions.map((s) => (
          <li key={s.id} className="row between">
            <span>
              <strong>{s.userName}</strong> from {s.address}
              <br />
              <span className="muted small">
                {s.door === 'network' ? 'Same network' : 'From elsewhere'}, last used{' '}
                {when(s.lastSeenAt)}
                <br />
                {s.browser}
              </span>
            </span>
            {can('endOutsideSession') ? (
              <ActionButton
                label={`Sign out ${s.userName}`}
                run={() => call('endOutsideSession', { id: s.id })}
                done={reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

interface AiRequest {
  name: string;
  returnsTo: string;
  mayAskChanges: boolean;
}

function LetAiIn({ done }: { done: () => void }) {
  const [code, setCode] = useState('');
  const [asks, setAsks] = useState<AiRequest | null>(null);
  const [changes, setChanges] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const answer = (allow: boolean) =>
    void run(() => call('answerOutsideAi', { code, allow, changes })).then((ok) => {
      if (!ok) return;
      setSaid(allow ? 'Allowed. Go back to the AI app; it goes on by itself.' : 'Refused.');
      setAsks(null);
      setCode('');
      setChanges(false);
      done();
    });
  if (asks !== null) {
    return (
      <div className="notice">
        <p>
          An app that calls itself <strong>{asks.name}</strong> asks to be let in as you. It goes
          back to <strong>{asks.returnsTo}</strong>. Anyone can choose such a name, so allow it only
          if you started this yourself and know that address.
        </p>
        {asks.mayAskChanges ? (
          <label className="check">
            <input
              type="checkbox"
              checked={changes}
              onChange={(e) => {
                setChanges(e.target.checked);
              }}
            />
            It may also ask for changes, which wait under Approvals
          </label>
        ) : (
          <p>It may only read.</p>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              answer(true);
            }}
          >
            Allow this app
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              answer(false);
            }}
          >
            Refuse
          </button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        setSaid(null);
        void run(async () => {
          setAsks(await call<AiRequest>('outsideAiRequest', { code }));
        });
      }}
    >
      <Field label="Code that the AI app’s page shows">
        <input
          required
          autoComplete="off"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      {said === null ? null : <p role="status">{said}</p>}
      <div className="row">
        <button type="submit" disabled={busy}>
          Look who asks
        </button>
      </div>
    </form>
  );
}

function AiCard({ mine, can, reload }: { mine: Mine; can: Can; reload: () => void }) {
  if (!mine.aiOn && mine.aiApps.length === 0) return null;
  return (
    <Card title="Connected online AI apps">
      {mine.aiAddress === null ? (
        <p className="muted">Online AI apps are switched off.</p>
      ) : (
        <>
          <p>
            In the AI app, add a custom connector with this address. Not every plan of every app
            allows that. The app then opens a page with a code to type here.
          </p>
          <CopyBox label="Address for the AI app" value={mine.aiAddress} />
          {can('answerOutsideAi') ? <LetAiIn done={reload} /> : null}
        </>
      )}
      <ul className="list">
        {mine.aiApps.map((a) => (
          <li key={a.id} className="row between">
            <span>
              <strong>{a.name}</strong> for {a.userName}
              <br />
              <span className="muted small">
                {a.cutOffAt === null
                  ? `${a.mayAskChanges ? 'May ask for changes' : 'Only reads'}, last used ${a.lastUsedAt === null ? 'never' : when(a.lastUsedAt)}, ends ${when(a.endsAt)}`
                  : `Cut off ${when(a.cutOffAt)}`}
              </span>
            </span>
            {a.cutOffAt === null && can('cutOffOutsideAi') ? (
              <ActionButton
                label={`Cut off ${a.name}`}
                run={() => call('cutOffOutsideAi', { id: a.id })}
                done={reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function OnlineFeaturesCard({ can }: { can: Can }) {
  const [found, setFound] = useState<{
    connected: boolean;
    features: { name: string; ready: boolean }[];
  } | null>(null);
  const waits = found?.features.filter((f) => !f.ready) ?? [];
  return (
    <Card title="Is your online relay up to date?">
      <p className="muted">
        New online features only work once your relay has the new program too. SAM can look which
        ones wait. It never changes the relay itself.
      </p>
      <ActionButton
        label="Check the relay"
        run={async () => {
          setFound(await call('onlineFeatures'));
        }}
      />
      {found === null ? null : !found.connected ? (
        <p role="status">No relay is connected.</p>
      ) : waits.length === 0 ? (
        <p role="status">Your relay can do everything this SAM can.</p>
      ) : (
        <div role="status">
          <p>These wait for the relay’s update:</p>
          <ul>
            {waits.map((f) => (
              <li key={f.name}>{f.name}</li>
            ))}
          </ul>
          {can('relayUpdate') ? (
            <>
              <ActionButton
                label="Get the relay’s new program"
                primary
                run={() => downloadFrom('relayUpdate', {}, 'sam-relay.js')}
              />
              <ol>
                <li>Sign in to Cloudflare and open Workers, then the one named like your relay.</li>
                <li>
                  Choose to edit its code. Copy what is there into a file first, as your way back.
                </li>
                <li>Put the text of sam-relay.js in its place, and press Deploy.</li>
                <li>Come back here and check the relay again.</li>
              </ol>
              <p className="muted">
                Leave its settings as they are: its storage and its admin token stay.
              </p>
            </>
          ) : null}
        </div>
      )}
    </Card>
  );
}

/** Phones, other computers and online AI apps: the owner's switches, and what each person uses. */
export function Outside({ can }: { can: Can }) {
  const mine = useLoad<Mine>('outsideMine');
  return (
    <>
      <Header title="Phones and other computers" />
      <SettingsTabs current="outside" can={can} />
      {can('outsideDoors') ? <OwnersPart reloadMine={mine.reload} /> : null}
      <ErrorNote error={mine.error} />
      {mine.data === null ? null : (
        <>
          <PhonesCard mine={mine.data} can={can} reload={mine.reload} />
          <ComputersCard mine={mine.data} can={can} reload={mine.reload} />
          <AiCard mine={mine.data} can={can} reload={mine.reload} />
        </>
      )}
      {can('onlineFeatures') ? <OnlineFeaturesCard can={can} /> : null}
    </>
  );
}
