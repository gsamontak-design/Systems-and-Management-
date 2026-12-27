import { MailServiceCard } from './MailService.js';
import { UsTextsCard } from './UsTexts.js';
import type { OwnAccount } from './OwnAccounts.js';
import { useEffect, useState, type ReactNode } from 'react';
import { call, when, type OutgoingWebhook, type WebhookDelivery } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { MoreAccounts } from './AppAccounts.js';
import { DiscordInboxCard, LiveLinksCard } from './LiveStarts.js';
import { MailboxesCard, type Mailbox } from './Mailboxes.js';

interface Job {
  name: string;
  label: string;
  active: boolean;
  lastRun: string | null;
  lastError: string | null;
}

interface Status {
  mailbox:
    | { connected: false }
    | {
        connected: true;
        email: string;
        server: string;
        readsReplies: boolean;
        newMailTickets: boolean;
        newMailContacts: boolean;
      };
  mailboxes: Mailbox[];
  texts: { connected: false } | { connected: true; from: string; whatsapp: boolean };
  stripe: { connected: false } | { connected: true; live: boolean };
  relay: { connected: boolean };
  jobs: Job[];
}

interface AiState {
  name: string;
  engine: 'builtin' | 'ollama';
  downloadBytes: number | null;
  unavailable: string | null;
  running: boolean;
  version: string | null;
  models: string[];
  model: string | null;
  ready: boolean;
  download: { model: string; status: string; percent: number | null; error: string | null } | null;
  ollamaDownloadUrl: string;
  /** The other computer whose AI answers, or null. */
  elsewhere: string | null;
}

const PROVIDERS: { value: string; label: string; help: string }[] = [
  {
    value: 'gmail',
    label: 'Gmail / Google Workspace',
    help: 'Use an app password: Google Account > Security > 2-Step Verification > App passwords.',
  },
  {
    value: 'outlook',
    label: 'Outlook.com / Hotmail',
    help: 'Use an app password from account.microsoft.com > Security.',
  },
  {
    value: 'microsoft365',
    label: 'Microsoft 365 (work email)',
    help: 'Your IT admin may need to allow "SMTP AUTH" for this mailbox.',
  },
  {
    value: 'icloud',
    label: 'iCloud Mail',
    help: 'Use an app-specific password from account.apple.com > Sign-In and Security.',
  },
  {
    value: 'yahoo',
    label: 'Yahoo Mail',
    help: 'Use an app password from Yahoo Account Security.',
  },
  { value: 'zoho', label: 'Zoho Mail', help: 'Use an app password if two-factor sign-in is on.' },
  { value: 'other', label: 'Other (your web host)', help: 'Your host lists these server names.' },
];

/** Connects the first mailbox, or with `add` one more. */
function MailboxForm({ onSaved, add = false }: { onSaved: () => void; add?: boolean }) {
  const [provider, setProvider] = useState('gmail');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [imapHost, setImapHost] = useState('');
  const [readReplies, setReadReplies] = useState(true);
  const [newMailTickets, setNewMailTickets] = useState(false);
  const { busy, error, run } = useAction();
  const other = provider === 'other';
  const help = PROVIDERS.find((p) => p.value === provider)?.help ?? '';
  const apps = useLoad<{ accounts: OwnAccount[] }[]>('ownApps');
  const accounts = (apps.data ?? [])
    .flatMap((a) => a.accounts)
    .filter((a) => a.uses.includes('mail'));
  const [accountId, setAccountId] = useState('');
  const account = accounts.find((a) => a.id === accountId);
  const microsoft = provider === 'microsoft365' || provider === 'outlook';
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        const mailbox: Record<string, unknown> =
          account === undefined
            ? { user, password, readReplies, newMailTickets }
            : { accountId, readReplies, newMailTickets };
        if (account !== undefined) {
          // Its address and servers are known.
        } else if (other) {
          mailbox.smtpHost = smtpHost;
          mailbox.smtpPort = Number(smtpPort);
          if (imapHost !== '') mailbox.imapHost = imapHost;
        } else {
          mailbox.preset = provider;
        }
        void run(() => call(add ? 'addMailbox' : 'saveMailbox', { mailbox })).then((ok) => {
          if (ok) {
            setPassword('');
            onSaved();
          }
        });
      }}
    >
      {accounts.length === 0 ? null : (
        <Field label="How SAM signs in">
          <select
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
            }}
          >
            <option value="">With an app password</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                With {a.provider === 'google' ? 'Google' : 'Microsoft'}, as {a.email}
              </option>
            ))}
          </select>
        </Field>
      )}
      {account === undefined ? (
        <>
          <Field label="Email provider">
            <select
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value);
              }}
            >
              {PROVIDERS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Email address">
            <input
              type="email"
              required
              value={user}
              onChange={(e) => {
                setUser(e.target.value);
              }}
            />
          </Field>
          <Field label="App password">
            <input
              type="password"
              required
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </Field>
          {other ? (
            <>
              <Field label="Outgoing mail server (SMTP)">
                <input
                  required
                  placeholder="mail.yourdomain.com"
                  value={smtpHost}
                  onChange={(e) => {
                    setSmtpHost(e.target.value);
                  }}
                />
              </Field>
              <Field label="Outgoing port">
                <input
                  type="number"
                  value={smtpPort}
                  onChange={(e) => {
                    setSmtpPort(e.target.value);
                  }}
                />
              </Field>
              <Field label="Incoming mail server (IMAP)">
                <input
                  placeholder="mail.yourdomain.com"
                  value={imapHost}
                  onChange={(e) => {
                    setImapHost(e.target.value);
                  }}
                />
              </Field>
            </>
          ) : null}
          <p className="muted">{help} SAM signs in to check before saving.</p>
          {microsoft ? (
            <p className="notice wide">
              {provider === 'microsoft365'
                ? 'At the end of December 2026 Microsoft switches off sending with a password for Microsoft 365, unless your IT admin allows it again. '
                : 'Microsoft may refuse a password here. '}
              The lasting way is to sign in with Microsoft: set it up under{' '}
              <a href="#/google-microsoft">Google and Microsoft</a>, then choose it here.
            </p>
          ) : null}
        </>
      ) : (
        <p className="muted">SAM signs in to check before saving. No password is kept.</p>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={readReplies}
          onChange={(e) => {
            setReadReplies(e.target.checked);
          }}
        />
        Read replies, unsubscribes and bounces (read-only, nothing is moved or deleted)
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={newMailTickets}
          onChange={(e) => {
            setNewMailTickets(e.target.checked);
          }}
        />
        Turn new emails into support tickets
      </label>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Checking…' : add ? 'Connect this mailbox' : 'Connect mailbox'}
        </button>
      </div>
    </form>
  );
}

function TextsForm({ onSaved }: { onSaved: () => void }) {
  const [account, setAccount] = useState({ accountSid: '', authToken: '', from: '', whatsapp: '' });
  const { busy, error, run } = useAction();
  const set = (key: keyof typeof account) => (e: { target: { value: string } }) => {
    setAccount({ ...account, [key]: e.target.value.trim() });
  };
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        const { whatsapp, ...rest } = account;
        void run(() =>
          call('saveTexts', {
            account: {
              provider: 'twilio',
              ...rest,
              ...(whatsapp === '' ? {} : { whatsappFrom: whatsapp }),
            },
          }),
        ).then((ok) => {
          if (ok) onSaved();
        });
      }}
    >
      <Field label="Twilio Account SID">
        <input required placeholder="AC…" value={account.accountSid} onChange={set('accountSid')} />
      </Field>
      <Field label="Twilio Auth Token">
        <input
          required
          type="password"
          autoComplete="new-password"
          value={account.authToken}
          onChange={set('authToken')}
        />
      </Field>
      <Field label="Send texts from">
        <input required placeholder="+447700900000" value={account.from} onChange={set('from')} />
      </Field>
      <Field label="WhatsApp number (optional)">
        <input placeholder="+447700900000" value={account.whatsapp} onChange={set('whatsapp')} />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Connect Twilio
        </button>
      </div>
    </form>
  );
}

function StripeForm({ onSaved }: { onSaved: () => void }) {
  const [secretKey, setKey] = useState('');
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => call('saveStripe', { account: { secretKey } })).then((ok) => {
          if (ok) {
            setKey('');
            onSaved();
          }
        });
      }}
    >
      <Field label="Stripe restricted key">
        <input
          required
          type="password"
          autoComplete="new-password"
          placeholder="rk_live_…"
          value={secretKey}
          onChange={(e) => {
            setKey(e.target.value);
          }}
        />
      </Field>
      <p className="muted">
        In Stripe, make a restricted key that can write Payment Links and read Checkout Sessions.
      </p>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Connect Stripe
        </button>
      </div>
    </form>
  );
}

function Connection({
  title,
  connected,
  summary,
  children,
}: {
  title: string;
  connected: boolean;
  summary: string;
  children: (done: () => void) => ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="connection">
      <div className="row spread">
        <strong>{title}</strong>
        <Badge tone={connected ? 'good' : 'plain'}>
          {connected ? 'Connected' : 'Not connected'}
        </Badge>
      </div>
      <p className="muted">{summary}</p>
      {editing ? (
        children(() => {
          setEditing(false);
        })
      ) : (
        <button
          type="button"
          onClick={() => {
            setEditing(true);
          }}
        >
          {connected ? 'Change' : 'Connect'} {title.toLowerCase()}
        </button>
      )}
    </div>
  );
}

export function Connections() {
  const status = useLoad<Status>('connections');
  const remove = useAction();
  if (status.error !== null) return <ErrorNote error={status.error} />;
  const s = status.data;
  if (s === null) return null;
  const reload = status.reload;
  return (
    <>
      <Card title="Connections">
        <p className="muted">
          SAM sends from your own accounts, so each business pays its own providers and the
          passwords stay on this computer.
        </p>
        <Connection
          title="Mailbox"
          connected={s.mailbox.connected}
          summary={
            s.mailbox.connected
              ? `Sending as ${s.mailbox.email} through ${s.mailbox.server}.${s.mailbox.readsReplies ? ' Reading replies.' : ''}${s.mailbox.newMailTickets ? ' New emails become tickets.' : ''}`
              : 'Connect your mailbox so automations, surveys, invoices and ticket answers can be emailed.'
          }
        >
          {(done) => (
            <MailboxForm
              onSaved={() => {
                done();
                reload();
              }}
            />
          )}
        </Connection>
        {s.mailbox.connected && s.mailbox.readsReplies ? (
          <>
            <label className="check">
              <input
                type="checkbox"
                checked={s.mailbox.newMailContacts}
                disabled={remove.busy}
                onChange={(e) => {
                  const on = e.target.checked;
                  void remove.run(() => call('setNewMailContacts', { on })).then(reload);
                }}
              />
              Add new people who email us to contacts
            </label>
            <p className="muted small">
              {s.mailbox.newMailContacts
                ? 'Newsletters, automatic emails and your own team are left out.'
                : s.mailbox.newMailTickets
                  ? 'Off: a new person’s email still becomes a ticket, with their address in it. To answer it from SAM, add them as a contact first.'
                  : 'Off: SAM only looks at email from people you already have.'}
            </p>
          </>
        ) : null}
        {s.mailbox.connected ? (
          <div className="row">
            <button
              type="button"
              disabled={remove.busy}
              onClick={() => {
                void remove.run(() => call('removeMailbox')).then(reload);
              }}
            >
              Disconnect mailbox
            </button>
          </div>
        ) : null}
        <Connection
          title="Text messages"
          connected={s.texts.connected}
          summary={
            s.texts.connected
              ? `Texting from ${s.texts.from}${s.texts.whatsapp ? ', with WhatsApp' : ''} (Twilio).`
              : 'Connect your Twilio account to send texts and WhatsApp messages.'
          }
        >
          {(done) => (
            <TextsForm
              onSaved={() => {
                done();
                reload();
              }}
            />
          )}
        </Connection>
        <Connection
          title="Card payments"
          connected={s.stripe.connected}
          summary={
            s.stripe.connected
              ? `Stripe is connected in ${s.stripe.live ? 'live' : 'test'} mode. Invoices get a pay-by-card link.`
              : 'Connect Stripe so invoices carry a pay-by-card link and payments are recorded.'
          }
        >
          {(done) => (
            <StripeForm
              onSaved={() => {
                done();
                reload();
              }}
            />
          )}
        </Connection>
        <ErrorNote error={remove.error} />
      </Card>
      <MailboxesCard
        boxes={s.mailboxes}
        reload={reload}
        addForm={(done) => <MailboxForm add onSaved={done} />}
      />
      {s.mailboxes.length === 0 ? null : <MailServiceCard boxes={s.mailboxes} reload={reload} />}
      {s.texts.connected ? <UsTextsCard /> : null}
      <AppsCard />
      <DiscordInboxCard />
      <LiveLinksCard />
      <OutgoingWebhooksCard />
      <Card title="Background work">
        <table className="table">
          <thead>
            <tr>
              <th>Job</th>
              <th>Last run</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {s.jobs.map((j) => (
              <tr key={j.name}>
                <td>{j.label}</td>
                <td>{j.lastRun === null ? '—' : when(j.lastRun)}</td>
                <td>
                  {!j.active ? (
                    <span className="muted">Waiting for a connection</span>
                  ) : j.lastRun === null ? (
                    <span className="muted">Starting soon</span>
                  ) : j.lastError === null ? (
                    <Badge tone="good">OK</Badge>
                  ) : (
                    <span className="error">{j.lastError}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row">
          <button type="button" onClick={reload}>
            Refresh
          </button>
        </div>
      </Card>
    </>
  );
}

/** Loads the AI state, starts the one-time download and keeps checking while it runs. */
function useAiState() {
  const ai = useLoad<AiState>('aiStatus');
  const download = useAction();
  const reload = ai.reload;
  const pending = ai.data?.download ?? null;
  const downloading = pending?.error === null && pending.status !== 'done';
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [downloading, reload]);
  const start = () => {
    void download.run(() => call('aiDownload')).then(reload);
  };
  return { ai, download, reload, downloading, start };
}

function DownloadProgress({ download }: { download: NonNullable<AiState['download']> }) {
  const text =
    download.error ??
    (download.status === 'done'
      ? `${download.model} is downloaded.`
      : `Downloading ${download.model}: ${download.status}${download.percent === null ? '' : ` ${String(download.percent)}%`}`);
  return (
    <>
      <p role="status">{text}</p>
      {download.error === null && download.status !== 'done' && download.percent !== null ? (
        <progress max={100} value={download.percent} aria-label="Download progress" />
      ) : null}
    </>
  );
}

function AiSetupBody({
  a,
  download,
  downloading,
  start,
}: {
  a: AiState;
  download: { busy: boolean; error: string | null };
  downloading: boolean;
  start: () => void;
}) {
  return (
    <div className="ai-setup">
      <p>
        {downloading
          ? `${a.name} is getting ready on this computer (a one-time download of IBM Granite from Hugging Face). You can keep using SAM meanwhile.`
          : a.downloadBytes === null
            ? 'Runs privately on this computer. One-time download from Hugging Face (IBM Granite).'
            : `Runs privately on this computer. One-time download of about ${(a.downloadBytes / 1e9).toFixed(1)} GB from Hugging Face (IBM Granite).`}
      </p>
      {a.download !== null ? <DownloadProgress download={a.download} /> : null}
      <ErrorNote error={download.error} />
      {downloading ? null : (
        <button type="button" className="primary" disabled={download.busy} onClick={start}>
          Set up Systems and Management AI
        </button>
      )}
    </div>
  );
}

/** One-click setup for the built-in AI. Shows nothing once it is ready or when Ollama is used. */
export function AiSetup() {
  const { ai, download, downloading, start } = useAiState();
  const a = ai.data;
  if (a?.engine !== 'builtin' || a.ready) return null;
  if (a.unavailable !== null) return <p className="muted">{a.unavailable}</p>;
  return <AiSetupBody a={a} download={download} downloading={downloading} start={start} />;
}

export function LocalAi() {
  const { ai, download, reload, downloading, start } = useAiState();
  if (ai.error !== null) return <ErrorNote error={ai.error} />;
  const a = ai.data;
  if (a === null) return null;
  if (a.elsewhere !== null) {
    return (
      <Card title={a.name}>
        <div className="row spread">
          <span>
            Answers come from the AI on your other computer ({a.elsewhere}). Change this under{' '}
            <a href="#/ai-reach">Ask from anywhere</a>.
          </span>
          <Badge tone="good">Other computer</Badge>
        </div>
      </Card>
    );
  }
  return (
    <Card title={a.name}>
      {a.engine === 'builtin' ? (
        <>
          <div className="row spread">
            <span>
              {a.ready
                ? 'Ready. Runs on this computer; nothing is sent online.'
                : downloading
                  ? 'Getting ready…'
                  : 'Not set up yet.'}
            </span>
            <Badge tone={a.ready ? 'good' : 'warn'}>{a.ready ? 'Ready' : 'Not ready'}</Badge>
          </div>
          {a.unavailable !== null ? (
            <p>{a.unavailable}</p>
          ) : a.ready ? (
            a.download !== null && a.download.error !== null ? (
              <DownloadProgress download={a.download} />
            ) : null
          ) : (
            <AiSetupBody a={a} download={download} downloading={downloading} start={start} />
          )}
          <div className="row">
            <button type="button" onClick={reload}>
              Check again
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="row spread">
            <span>
              {a.model === null
                ? 'The local AI is turned off.'
                : `Model: ${a.model} (runs on this computer)`}
            </span>
            <Badge tone={a.ready ? 'good' : 'warn'}>{a.ready ? 'Ready' : 'Not ready'}</Badge>
          </div>
          {!a.running ? (
            <p>
              Ollama is not running. Install it free from{' '}
              <a href={a.ollamaDownloadUrl} target="_blank" rel="noreferrer">
                ollama.com/download
              </a>
              , open it, then check again.
            </p>
          ) : (
            <p className="muted">Ollama {a.version ?? ''} is running.</p>
          )}
          {a.download !== null ? <DownloadProgress download={a.download} /> : null}
          <ErrorNote error={download.error} />
          <div className="row">
            {a.running && !a.ready && a.model !== null && !downloading ? (
              <button
                type="button"
                className="primary"
                disabled={download.busy}
                onClick={() => {
                  void download.run(() => call('aiDownload')).then(reload);
                }}
              >
                Download the AI model
              </button>
            ) : null}
            <button type="button" onClick={reload}>
              Check again
            </button>
          </div>
        </>
      )}
    </Card>
  );
}

interface AppStatus {
  app: string;
  label: string;
  help: string;
  connected: boolean;
  fields: { key: string; label: string; secret: boolean; placeholder?: string }[];
  shown: Record<string, string>;
}

const CHAT_APPS = new Set(['slack', 'teams', 'discord']);

/** Slack, Teams, Discord, Google Sheets, Notion and Airtable, for automation steps. */
function AppsCard() {
  const apps = useLoad<AppStatus[]>('apps');
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  if (apps.data === null) return <ErrorNote error={apps.error} />;
  return (
    <Card title="Apps for automations">
      <p className="muted">
        Connect the apps your automations should send to. Each link or key stays on this computer.
      </p>
      {apps.data.map((a) => (
        <div className="connection" key={a.app}>
          <div className="row spread">
            <strong>{a.label}</strong>
            <Badge tone={a.connected ? 'good' : 'plain'}>
              {a.connected ? 'Connected' : 'Not connected'}
            </Badge>
          </div>
          {open === a.app ? (
            <form
              className="form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                void action
                  .run(() => call('saveApp', { app: a.app, settings: form }))
                  .then((ok) => {
                    if (ok) {
                      setOpen(null);
                      setNote(`${a.label} is connected.`);
                      apps.reload();
                    }
                  });
              }}
            >
              <p className="muted pre">{a.help}</p>
              {a.fields.map((f) => (
                <Field key={f.key} label={f.label}>
                  <input
                    {...(f.secret ? { type: 'password', autoComplete: 'new-password' } : {})}
                    placeholder={f.placeholder ?? ''}
                    value={form[f.key] ?? ''}
                    onChange={(e) => {
                      setForm({ ...form, [f.key]: e.target.value });
                    }}
                  />
                </Field>
              ))}
              <div className="row">
                <button type="submit" className="primary" disabled={action.busy}>
                  Save {a.label}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  setOpen(a.app);
                  setNote(null);
                  setForm(Object.fromEntries(Object.entries(a.shown).filter(([, v]) => v !== '')));
                }}
              >
                {a.connected ? 'Change' : 'Connect'} {a.label}
              </button>
              {a.connected && CHAT_APPS.has(a.app) ? (
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => {
                    void action
                      .run(() => call('testApp', { app: a.app }))
                      .then((ok) => {
                        if (ok) setNote(`Sent a test message to ${a.label}.`);
                      });
                  }}
                >
                  Send a test to {a.label}
                </button>
              ) : null}
              {a.connected ? (
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => {
                    void action.run(() => call('removeApp', { app: a.app })).then(apps.reload);
                  }}
                >
                  Disconnect {a.label}
                </button>
              ) : null}
            </div>
          )}
          {a.connected ? <MoreAccounts app={a} /> : null}
        </div>
      ))}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

const DELIVERY: Record<WebhookDelivery['status'], [string, 'good' | 'bad' | 'plain']> = {
  sent: ['Delivered', 'good'],
  pending: ['Will try again', 'plain'],
  failed: ['Failed', 'bad'],
  cancelled: ['Dropped', 'plain'],
};

/** Outgoing webhooks: SAM posts events (a won deal, a new contact) to another app. */
function OutgoingWebhooksCard() {
  const hooks = useLoad<OutgoingWebhook[]>('outgoingWebhooks');
  const [editing, setEditing] = useState<OutgoingWebhook | 'new' | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [tests, setTests] = useState(0);
  const [form, setForm] = useState({ name: '', url: '', events: '' });
  const action = useAction();
  if (hooks.data === null) return <ErrorNote error={hooks.error} />;
  const open = (h: OutgoingWebhook | 'new') => {
    setEditing(h);
    setForm(
      h === 'new'
        ? { name: '', url: '', events: '' }
        : { name: h.name, url: h.url, events: h.events.join(', ') },
    );
  };
  return (
    <Card title="Outgoing webhooks">
      <p className="muted">
        Tell another app (Zapier, Make, your own website) when something happens in SAM, such as a
        won deal or a new contact. SAM posts the details to the app&apos;s https address, signed
        with a secret so the app knows it came from you.
      </p>
      {hooks.data.map((h) => (
        <div className="connection" key={h.id}>
          <div className="row spread">
            <strong>{h.name}</strong>
            <Badge tone={h.disabledAt === null ? 'good' : 'bad'}>
              {h.disabledAt === null ? 'On' : 'Off'}
            </Badge>
          </div>
          <p className="muted">
            {h.url} · {h.events.join(', ')}
            {h.disabledReason === null ? '' : ` · ${h.disabledReason}`}
          </p>
          <CopyBox label={`Secret for ${h.name}`} value={h.secret} />
          <div className="row">
            <ActionButton
              label={`Send a test to ${h.name}`}
              run={async () => {
                const d = await call<WebhookDelivery>('testOutgoingWebhook', { id: h.id });
                setLog(h.id);
                setTests((n) => n + 1);
                if (d.status !== 'sent')
                  throw new Error(`The test didn't arrive: ${d.error ?? ''}`);
              }}
            />
            <button
              type="button"
              onClick={() => {
                setLog(log === h.id ? null : h.id);
              }}
            >
              {log === h.id ? 'Hide deliveries' : 'Deliveries'}
            </button>
            <button
              type="button"
              onClick={() => {
                open(h);
              }}
            >
              Change {h.name}
            </button>
            <ActionButton
              label={`${h.disabledAt === null ? 'Turn off' : 'Turn on'} ${h.name}`}
              run={() =>
                call('setOutgoingWebhookDisabled', { id: h.id, disabled: h.disabledAt === null })
              }
              done={hooks.reload}
            />
            <ActionButton
              label={`Delete ${h.name}`}
              confirm={`Delete the webhook "${h.name}" and its delivery log?`}
              run={() => call('deleteOutgoingWebhook', { id: h.id })}
              done={hooks.reload}
            />
          </div>
          {log === h.id ? <Deliveries key={tests} id={h.id} /> : null}
        </div>
      ))}
      {editing === null ? (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              open('new');
            }}
          >
            Add an outgoing webhook
          </button>
        </div>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            const hook = {
              name: form.name,
              url: form.url,
              events: form.events
                .split(',')
                .map((p) => p.trim())
                .filter((p) => p !== ''),
            };
            void action
              .run(() =>
                editing === 'new'
                  ? call('createOutgoingWebhook', { hook })
                  : call('updateOutgoingWebhook', { id: editing.id, hook }),
              )
              .then((ok) => {
                if (ok) {
                  setEditing(null);
                  hooks.reload();
                }
              });
          }}
        >
          <Field label="Webhook name">
            <input
              required
              value={form.name}
              onChange={(e) => {
                setForm({ ...form, name: e.target.value });
              }}
            />
          </Field>
          <Field label="Address (https://)">
            <input
              required
              type="url"
              placeholder="https://hooks.zapier.com/…"
              value={form.url}
              onChange={(e) => {
                setForm({ ...form, url: e.target.value });
              }}
            />
          </Field>
          <Field label="Events (comma-separated, * for any)">
            <input
              required
              placeholder="deal.won, contact.*, form.submitted"
              value={form.events}
              onChange={(e) => {
                setForm({ ...form, events: e.target.value });
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              Save webhook
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

function Deliveries({ id }: { id: string }) {
  const log = useLoad<WebhookDelivery[]>('webhookDeliveries', { id });
  if (log.data === null) return <ErrorNote error={log.error} />;
  if (log.data.length === 0) return <p className="muted">Nothing sent yet.</p>;
  return (
    <table className="table" aria-label="Deliveries">
      <thead>
        <tr>
          <th>When</th>
          <th>Event</th>
          <th>Result</th>
          <th>Tries</th>
        </tr>
      </thead>
      <tbody>
        {log.data.map((d) => {
          const [label, tone] = DELIVERY[d.status];
          return (
            <tr key={d.id}>
              <td>{when(d.createdAt)}</td>
              <td>{d.eventType}</td>
              <td>
                <Badge tone={tone}>{label}</Badge>{' '}
                {d.error ??
                  (d.responseStatus === null ? '' : `answered ${String(d.responseStatus)}`)}
              </td>
              <td>{d.attempts}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
