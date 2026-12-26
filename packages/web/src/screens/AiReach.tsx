import { useState, type ReactNode } from 'react';
import { call, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;
interface Person {
  id: string;
  name: string;
  via: 'text' | 'slack';
  address: string;
  since: string;
  asked: number;
}
interface Settings {
  web: boolean;
  wikipedia: string;
  monthlyMax: number;
  texts: boolean;
  slack: boolean;
  otherEngine: boolean;
  light: boolean;
}
interface Reach {
  settings: Settings;
  slack: { team: string | null; on: boolean; connected: boolean; problem: string | null };
  texts: { from: string; whatsapp: boolean } | null;
  mine: Person[];
  everyone: Person[];
  owner: boolean;
}
interface CardProps {
  reach: Reach;
  can: Can;
  reload: () => void;
}

/** One way in or out: on or off, and who may change that. */
function Switch({
  name,
  label,
  reach,
  can,
  reload,
  confirm,
  ready = true,
}: CardProps & {
  name: 'web' | 'texts' | 'slack' | 'otherEngine';
  label: string;
  confirm: string;
  ready?: boolean;
}) {
  const on = reach.settings[name];
  const save = (value: boolean) => call('saveAiReach', { settings: { [name]: value } });
  return (
    <div className="row spread">
      <Badge tone={on ? 'good' : 'plain'}>{on ? 'On' : 'Off'}</Badge>
      {!can('saveAiReach') ? null : on ? (
        <ActionButton label={`Turn off ${label}`} run={() => save(false)} done={reload} />
      ) : reach.owner ? (
        ready ? (
          <ActionButton
            primary
            label={`Turn on ${label}`}
            confirm={confirm}
            run={() => save(true)}
            done={reload}
          />
        ) : null
      ) : (
        <span className="muted small">Only the owner can turn this on.</span>
      )}
    </div>
  );
}

function WebCard(props: CardProps) {
  const { reach, can, reload } = props;
  const sent = useLoad<{ id: string; who: string | null; way: string; sent: string; at: string }[]>(
    can('webLookups') ? 'webLookups' : null,
  );
  const status = useLoad<{ web: { hasKey: boolean; usedThisMonth: number } }>('aiHere');
  const key = status.data?.web;
  return (
    <Card title="Looking things up on the web">
      <p>
        When on, everyone in your team can look something up from Ask SAM. The words that go out are
        shown first, without customers’ details. They go to Wikipedia, to pages you name, or to
        Brave Search with your own key. What a page says can never make SAM do anything.
      </p>
      <Switch
        {...props}
        name="web"
        label="web lookups"
        confirm="Let your team look things up on the web? The words they agree to leave this computer."
      />
      {can('saveWebSearchKey') ? (
        <>
          <SpecForm
            key={`${reach.settings.wikipedia} ${String(reach.settings.monthlyMax)}`}
            specs={[
              {
                key: 'wikipedia',
                label: 'Language of Wikipedia (en, de, fr…)',
                required: true,
              },
              {
                key: 'monthlyMax',
                label: 'Most searches a month with your own key',
                type: 'number',
                required: true,
              },
            ]}
            initial={{
              wikipedia: reach.settings.wikipedia,
              monthlyMax: String(reach.settings.monthlyMax),
            }}
            submit="Save these"
            onSubmit={async (v) => {
              await call('saveAiReach', { settings: v });
              reload();
            }}
          />
          <h3>Search the whole web with your own key</h3>
          <p className="muted small">
            Search engines don’t let programs search for free without an account. If you want this,
            make an account with Brave Search API yourself and paste its key. Brave may ask for a
            card and charges above its free credit: check its prices first.
          </p>
          {key?.hasKey === true ? (
            <div className="row spread">
              <span>Your key is saved. Used {key.usedThisMonth} times this month.</span>
              <ActionButton
                label="Forget the search key"
                run={() => call('saveWebSearchKey')}
                done={status.reload}
              />
            </div>
          ) : (
            <SpecForm
              specs={[
                { key: 'key', label: 'Brave Search API key', type: 'password', required: true },
              ]}
              submit="Save the key"
              onSubmit={async (v) => {
                await call('saveWebSearchKey', v);
                status.reload();
              }}
            />
          )}
        </>
      ) : null}
      {sent.data === null || sent.data.length === 0 ? null : (
        <details>
          <summary>What was sent out lately</summary>
          <ul className="plain">
            {sent.data.map((s) => (
              <li key={s.id}>
                {s.sent}{' '}
                <span className="muted small">
                  {s.who ?? 'Someone who left'}, {when(s.at)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

function PhoneCard(props: CardProps) {
  const { reach, can, reload } = props;
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const action = useAction();
  const mine = reach.mine.find((p) => p.via === 'text');
  return (
    <Card title="Ask SAM by text">
      <p>
        When on, team members who confirmed their own mobile can text a question to your business
        number{reach.texts === null ? '' : ` (${reach.texts.from})`} and get a short answer
        {reach.texts?.whatsapp === true ? ', by WhatsApp too' : ''}. Everyone else’s texts go to
        your inbox as always.
      </p>
      <ul>
        <li>The sender of a text can be faked, so answers only go to the confirmed mobile.</li>
        <li>Nothing asked by text changes anything until it is approved inside SAM.</li>
        <li>
          Answers leave out email addresses and phone numbers, but texts are not secret: your phone
          company and Twilio can read them.
        </li>
        <li>
          Twilio charges you for each text. Up to 20 questions an hour are answered for each person,
          within a minute or two while SAM is open.
        </li>
      </ul>
      {reach.texts === null ? (
        <p>
          This needs your own Twilio number: connect it under{' '}
          <a href="#/settings">Business and connections</a> first.
        </p>
      ) : null}
      <Switch
        {...props}
        name="texts"
        label="asking by text"
        ready={reach.texts !== null}
        confirm="Let team members with a confirmed mobile ask SAM by text?"
      />
      {reach.settings.texts && can('startReachPhone') ? (
        mine !== undefined ? (
          <div className="row spread">
            <span>
              Your mobile <strong>{mine.address}</strong> is confirmed.
            </span>
            <ActionButton
              label="Remove my mobile"
              run={() => call('removeReachPerson', { id: mine.id })}
              done={reload}
            />
          </div>
        ) : sentTo === null ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                const r = await call<{ phone: string }>('startReachPhone', { phone });
                setSentTo(r.phone);
              });
            }}
          >
            <Field label="Your own mobile number">
              <input
                required
                type="tel"
                placeholder="+44 7700 900123"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                }}
              />
            </Field>
            <button type="submit" className="primary" disabled={action.busy}>
              Text me a code
            </button>
          </form>
        ) : (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(() => call('confirmReachPhone', { confirmation: code }))
                .then((ok) => {
                  if (!ok) return;
                  setSentTo(null);
                  setCode('');
                  reload();
                });
            }}
          >
            <Field label={`The code we texted to ${sentTo}`}>
              <input
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                }}
              />
            </Field>
            <button type="submit" className="primary" disabled={action.busy}>
              Confirm my mobile
            </button>
            <button
              type="button"
              onClick={() => {
                setSentTo(null);
              }}
            >
              Use another number
            </button>
          </form>
        )
      ) : null}
      <ErrorNote error={action.error} />
    </Card>
  );
}

const STEPS: ReactNode[] = [
  <>
    Open api.slack.com/apps, press “Create New App”, then “From scratch”, and choose your workspace.
  </>,
  <>
    Under “Socket Mode”, turn it on and make a token with “connections:write”. It starts with xapp.
  </>,
  <>
    Under “OAuth & Permissions”, add these bot scopes: app_mentions:read, chat:write and im:history.
  </>,
  <>Under “Event Subscriptions”, turn it on and add the bot events app_mention and message.im.</>,
  <>Under “App Home”, allow people to send messages to the app.</>,
  <>Press “Install to Workspace” and copy the bot token. It starts with xoxb.</>,
];

function SlackCard(props: CardProps) {
  const { reach, can, reload } = props;
  const [code, setCode] = useState<string | null>(null);
  const action = useAction();
  const { slack } = reach;
  const mine = reach.mine.find((p) => p.via === 'slack');
  return (
    <Card title="Ask SAM in Slack">
      <p>
        When on, team members who connected their own Slack account can ask SAM in a direct message,
        or by naming the app in a channel. Only they see the answer, and only what they may see in
        SAM. Changes wait for approval inside SAM. Questions and answers pass through Slack and stay
        in its history.
      </p>
      {slack.team === null ? (
        reach.owner && can('saveSlackChat') ? (
          <>
            <details>
              <summary>How to make your Slack app</summary>
              <ol>
                {STEPS.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            </details>
            <SpecForm
              specs={[
                {
                  key: 'appToken',
                  label: 'App-level token (xapp-…)',
                  type: 'password',
                  required: true,
                },
                { key: 'botToken', label: 'Bot token (xoxb-…)', type: 'password', required: true },
              ]}
              submit="Connect the Slack app"
              onSubmit={async (v) => {
                await call('saveSlackChat', { app: v });
                reload();
              }}
            />
          </>
        ) : (
          <p className="muted">The owner has not connected a Slack app yet.</p>
        )
      ) : (
        <>
          <p>
            Slack workspace: <strong>{slack.team}</strong>.{' '}
            {!slack.on
              ? null
              : slack.connected
                ? 'Connected.'
                : 'Connecting. This can take a few seconds.'}
          </p>
          {slack.problem === null ? null : <p className="error">{slack.problem}.</p>}
          <Switch
            {...props}
            name="slack"
            label="asking in Slack"
            confirm="Let team members who connect their Slack account ask SAM there?"
          />
          {!slack.on || !can('startReachSlack') ? null : mine !== undefined ? (
            <div className="row spread">
              <span>Your Slack account is connected.</span>
              <ActionButton
                label="Disconnect my Slack"
                run={() => call('removeReachPerson', { id: mine.id })}
                done={reload}
              />
            </div>
          ) : code === null ? (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                void action.run(async () => {
                  setCode((await call<{ code: string }>('startReachSlack')).code);
                });
              }}
            >
              Connect my Slack
            </button>
          ) : (
            <div className="row">
              <span>
                Send this code to the app in Slack, in a direct message, within 10 minutes:{' '}
                <strong>{code}</strong>. Give it to nobody.
              </span>
              <button
                type="button"
                onClick={() => {
                  setCode(null);
                  reload();
                }}
              >
                I sent it
              </button>
            </div>
          )}
          <ErrorNote error={action.error} />
          {can('removeSlackChat') ? (
            <ActionButton
              label="Remove the Slack app"
              confirm="Remove the Slack app and everyone’s connection to it?"
              run={() => call('removeSlackChat')}
              done={reload}
            />
          ) : null}
        </>
      )}
      <p className="muted small">
        You can’t ask SAM from Microsoft Teams. Microsoft lets an app look for new Teams messages
        only once a day, unless it has a public web address that Microsoft can call, and this
        computer has none. Automations can write in a Teams channel already.
      </p>
    </Card>
  );
}

interface Computer {
  check: {
    able: boolean;
    summary: string;
    parts: { label: string; value: string; ok: boolean }[];
  };
  other: { on: boolean; address: string | null; model: string | null };
  light: boolean;
}

function ComputerCard(props: CardProps) {
  const { reach, can, reload } = props;
  const pc = useLoad<Computer>('aiComputer');
  const [form, setForm] = useState({ address: '', model: '', key: '' });
  const [understood, setUnderstood] = useState(false);
  const [light, setLight] = useState(reach.settings.light);
  const action = useAction();
  if (pc.data === null) return <ErrorNote error={pc.error} />;
  const { check, other } = pc.data;
  const box = (name: keyof typeof form, label: string, placeholder: string, type = 'text') => (
    <Field label={label}>
      <input
        required
        type={type}
        autoComplete={type === 'password' ? 'new-password' : 'off'}
        placeholder={placeholder}
        value={form[name]}
        onChange={(e) => {
          setForm({ ...form, [name]: e.target.value });
        }}
      />
    </Field>
  );
  return (
    <Card title="The computer the AI works on">
      <p>{check.summary}</p>
      <ul className="plain">
        {check.parts.map((p) => (
          <li key={p.label} className="row">
            <Badge tone={p.ok ? 'good' : 'warn'}>{p.ok ? 'Good' : 'Not ideal'}</Badge>
            <span>
              {p.label}: {p.value}
            </span>
          </li>
        ))}
      </ul>
      <label className="row">
        <input
          type="checkbox"
          checked={light}
          disabled={action.busy}
          onChange={(e) => {
            const next = e.target.checked;
            setLight(next);
            void action
              .run(() => call('saveAiReach', { settings: { light: next } }))
              .then((ok) => {
                if (ok) reload();
                else setLight(!next);
              });
          }}
        />
        Lighter work for the AI
      </label>
      <p className="muted small">
        The AI then frees this computer’s memory after 2 minutes instead of 15. It no longer guesses
        customers’ moods, translates chats or reads emails for deal news by itself. The first answer
        after a pause takes longer.
      </p>
      <h3>Use the AI on another computer of yours</h3>
      <p>
        For when this computer has too little memory. You set up an AI engine that speaks the OpenAI
        format there (llama.cpp or LM Studio, with a key). SAM only uses an address inside your own
        network.
      </p>
      {other.address === null ? (
        reach.owner ? (
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(() => call('saveOtherEngine', { engine: { ...form, understood } }))
                .then((ok) => {
                  if (!ok) return;
                  setForm({ address: '', model: '', key: '' });
                  pc.reload();
                });
            }}
          >
            {box('address', 'Address of the other computer', 'http://192.168.1.20:8080')}
            {box('model', 'Name of its model', 'granite4.2:8b')}
            {box('key', 'Its key', 'At least 8 characters', 'password')}
            <label className="row">
              <input
                type="checkbox"
                required
                checked={understood}
                onChange={(e) => {
                  setUnderstood(e.target.checked);
                }}
              />
              I know that what the AI reads, customers’ details too, then goes to that computer
            </label>
            <p className="muted small">
              With an address that starts with http, it travels over your network without a lock:
              use only a network you trust. macOS may ask whether SAM may find devices on your
              network.
            </p>
            <div className="row">
              <button type="submit" className="primary" disabled={action.busy}>
                {action.busy ? 'Asking it…' : 'Check and save'}
              </button>
            </div>
          </form>
        ) : (
          <p className="muted">Only the owner can set this up.</p>
        )
      ) : (
        <>
          <p>
            <strong>{other.address}</strong>, model {other.model}
          </p>
          <Switch
            {...props}
            reload={() => {
              reload();
              pc.reload();
            }}
            name="otherEngine"
            label="the other computer"
            confirm="Send what the AI reads, customers’ details too, to that computer?"
          />
          {can('removeOtherEngine') ? (
            <ActionButton
              label="Forget the other computer"
              run={() => call('removeOtherEngine')}
              done={pc.reload}
            />
          ) : null}
        </>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

function PeopleCard({ reach, reload }: { reach: Reach; reload: () => void }) {
  return (
    <Card title="Who can ask from outside">
      {reach.everyone.length === 0 ? <Empty>Nobody yet.</Empty> : null}
      <ul className="plain">
        {reach.everyone.map((p) => (
          <li key={p.id} className="row spread">
            <span>
              <strong>{p.name}</strong>{' '}
              {p.via === 'text' ? `by text from ${p.address}` : 'in Slack'}{' '}
              <span className="muted small">
                since {when(p.since)}, {p.asked} asked in the last day
              </span>
            </span>
            <ActionButton
              label={`Stop ${p.name} ${p.via === 'text' ? 'by text' : 'in Slack'}`}
              run={() => call('removeReachPerson', { id: p.id })}
              done={reload}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Where SAM's AI can be asked from, what it may look up, and on which computer it works. */
export function AiReach({ can }: { can: Can }) {
  const reach = useLoad<Reach>('aiReach');
  const r = reach.data;
  return (
    <>
      <Header title="Ask from anywhere" />
      <SettingsTabs current="ai-reach" can={can} />
      <ErrorNote error={reach.error} />
      {r === null ? null : (
        <>
          <PhoneCard reach={r} can={can} reload={reach.reload} />
          <SlackCard reach={r} can={can} reload={reach.reload} />
          {can('saveAiReach') ? <PeopleCard reach={r} reload={reach.reload} /> : null}
          <WebCard reach={r} can={can} reload={reach.reload} />
          {can('aiComputer') ? <ComputerCard reach={r} can={can} reload={reach.reload} /> : null}
        </>
      )}
    </>
  );
}
