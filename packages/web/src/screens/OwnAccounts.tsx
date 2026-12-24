import { useEffect, useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;
export type Provider = 'google' | 'microsoft';
type Use = 'mail' | 'calendar' | 'files' | 'team';

export interface OwnAccount {
  id: string;
  provider: Provider;
  email: string;
  personal: boolean;
  uses: Use[];
  problem: string | null;
}
interface OwnApp {
  provider: Provider;
  clientId: string | null;
  tenant: string | null;
  accounts: OwnAccount[];
}

export const NAMES: Record<Provider, string> = { google: 'Google', microsoft: 'Microsoft' };
const USES: Record<Use, string> = {
  mail: 'Email: send, and read replies',
  calendar: 'Calendar: bookings in your calendar, and video links',
  files: 'Files: find files in Google Drive or OneDrive (SAM only reads)',
  team: 'Team: read the members of a company group',
};
const SHORT: Record<Use, string> = {
  mail: 'email',
  calendar: 'calendar',
  files: 'files',
  team: 'team',
};

const STEPS: Record<Provider, string[]> = {
  google: [
    'Open console.cloud.google.com with the Google account of your business, and make a project.',
    'Under “APIs & Services” > “Library”, switch on what you will use: Google Calendar API, Google Drive API, Admin SDK API. Email needs none of these.',
    'Under “Google Auth Platform” > “Audience”, choose “Internal” if you have Google Workspace. Otherwise choose “External”, and press “Publish app”. While it says “Testing”, Google ends the permission after 7 days.',
    'Under “Clients”, make a client of the kind “Desktop app”. Copy its Client ID and Client secret here.',
    'With an “External” app that Google has not checked, Google shows a warning page the first time. It is your own app: choose “Advanced” to go on.',
  ],
  microsoft: [
    'Open entra.microsoft.com with an admin account of your business. Go to “App registrations” > “New registration”.',
    'Choose accounts of your own company only. (For a personal Outlook.com mailbox, also allow personal Microsoft accounts, and leave the tenant ID empty here.)',
    'Under “Authentication”, add the platform “Mobile and desktop applications” with this address: http://localhost/own-sign-in',
    'On the same page, set “Allow public client flows” to “Yes”. No secret is needed.',
    'From “Overview”, copy the Application (client) ID and the Directory (tenant) ID here.',
    'To read the members of a group, your admin must also agree for the company on Microsoft’s page.',
  ],
};

/** Opens the company's own page in the browser, and waits here to hear how it went. */
export function OwnFlow({
  provider,
  start,
  check,
  onStop,
}: {
  provider: Provider;
  start: () => Promise<{ url: string; ticket: string }>;
  /** True when it is finished; it throws what went wrong. */
  check: (ticket: string) => Promise<boolean>;
  onStop: () => void;
}) {
  const [open, setOpen] = useState<{ url: string; ticket: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const name = NAMES[provider];
  const ticket = open?.ticket;
  useEffect(() => {
    if (ticket === undefined) return;
    let timer: number | undefined;
    let left = false;
    const look = async () => {
      try {
        if (await check(ticket)) return;
        if (!left) timer = window.setTimeout(() => void look(), 1500);
      } catch (e) {
        setProblem(e instanceof Error ? e.message : String(e));
        setOpen(null);
      }
    };
    void look();
    return () => {
      left = true;
      window.clearTimeout(timer);
    };
    // One wait for each ticket.
  }, [ticket]);
  if (open !== null) {
    return (
      <div className="row" role="status">
        <a className="button primary" href={open.url} target="_blank" rel="noreferrer">
          Open {name}’s page
        </a>
        <span className="muted">Waiting for you to finish there…</span>
        <button type="button" className="link" onClick={onStop}>
          Stop
        </button>
      </div>
    );
  }
  return (
    <>
      <ErrorNote error={error ?? problem} />
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setProblem(null);
          void run(async () => {
            setOpen(await start());
          });
        }}
      >
        Sign in with {name}
      </button>
    </>
  );
}

function AppForm({ app, saved }: { app: OwnApp; saved: () => void }) {
  const [clientId, setClientId] = useState(app.clientId ?? '');
  const [other, setOther] = useState(app.tenant ?? '');
  const { busy, error, run } = useAction();
  const google = app.provider === 'google';
  return (
    <form
      className="form-grid"
      aria-label={`Your ${NAMES[app.provider]} app`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('saveOwnApp', {
            provider: app.provider,
            app: google ? { clientId, secret: other } : { clientId, tenant: other },
          }),
        ).then((ok) => {
          if (ok) saved();
        });
      }}
    >
      <Field label={google ? 'Client ID' : 'Application (client) ID'}>
        <input
          required
          value={clientId}
          onChange={(e) => {
            setClientId(e.target.value);
          }}
        />
      </Field>
      <Field label={google ? 'Client secret' : 'Directory (tenant) ID'}>
        <input
          {...(google ? { type: 'password', autoComplete: 'new-password', required: true } : {})}
          value={other}
          onChange={(e) => {
            setOther(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save {NAMES[app.provider]} app
        </button>
      </div>
    </form>
  );
}

function ProviderCard({ app, reload }: { app: OwnApp; reload: () => void }) {
  const [uses, setUses] = useState<Use[]>([]);
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const name = NAMES[app.provider];
  const check = async (ticket: string) => {
    const s = await call<{ state: string; message?: string; missing?: Use[] }>(
      'ownAccountProgress',
      { ticket },
    );
    if (s.state === 'waiting') return false;
    if (s.state === 'failed') throw new Error(s.message);
    const missing = s.missing ?? [];
    setNote(
      missing.length === 0
        ? 'Connected.'
        : `Connected, but not for ${missing.map((m) => SHORT[m]).join(' and ')}: that box was not ticked on ${name}’s page.`,
    );
    setUses([]);
    setRound((n) => n + 1);
    reload();
    return true;
  };
  const flow = (key: string, args: Record<string, unknown>) => (
    <OwnFlow
      key={`${key} ${String(round)}`}
      provider={app.provider}
      start={() => call('startOwnAccount', { provider: app.provider, ...args })}
      check={check}
      onStop={() => {
        setRound((n) => n + 1);
      }}
    />
  );
  return (
    <Card title={name}>
      <details open={app.clientId === null}>
        <summary>How to make your own app at {name}</summary>
        <ol className="muted">
          {STEPS[app.provider].map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </details>
      {app.clientId === null || editing ? (
        <AppForm
          app={app}
          saved={() => {
            setEditing(false);
            reload();
          }}
        />
      ) : (
        <>
          <p>
            <Badge tone="good">Your app is saved</Badge>{' '}
            <button
              type="button"
              className="link"
              onClick={() => {
                setEditing(true);
              }}
            >
              Change the {name} app
            </button>
          </p>
          <ul className="plain">
            {app.accounts.map((a) => (
              <li key={a.id}>
                <strong>{a.email}</strong>{' '}
                <span className="muted">for {a.uses.map((u) => SHORT[u]).join(', ')}</span>
                {a.problem === null ? null : (
                  <>
                    <p className="error">{a.problem}</p>
                    {flow(a.id, { accountId: a.id, uses: a.uses })}
                  </>
                )}{' '}
                <ActionButton
                  label={`Disconnect ${a.email}`}
                  confirm={`Disconnect ${a.email}? SAM forgets its keys.`}
                  run={async () => {
                    setNote(
                      (await call<{ note: string }>('disconnectOwnAccount', { id: a.id })).note,
                    );
                  }}
                  done={reload}
                />
              </li>
            ))}
          </ul>
          <fieldset>
            <legend>Connect an account. What may SAM use it for?</legend>
            {(Object.keys(USES) as Use[]).map((u) => (
              <label key={u} className="check">
                <input
                  type="checkbox"
                  checked={uses.includes(u)}
                  onChange={(e) => {
                    setUses(e.target.checked ? [...uses, u] : uses.filter((x) => x !== u));
                  }}
                />
                {USES[u]}
              </label>
            ))}
            {uses.length === 0 ? (
              <p className="muted small">Tick at least one. {name} is asked for nothing else.</p>
            ) : (
              flow(uses.join(), { uses })
            )}
          </fieldset>
          {app.accounts.length > 0 ? null : (
            <ActionButton
              label={`Remove the ${name} app`}
              confirm={`Remove your ${name} app from SAM? Nobody can sign in with ${name} any more.`}
              run={() => call('removeOwnApp', { provider: app.provider })}
              done={reload}
            />
          )}
        </>
      )}
      {note === null ? null : <p role="status">{note}</p>}
    </Card>
  );
}

/** Whether staff may look for files too. */
function DriveForTeam() {
  const saved = useLoad<boolean>('cloudFilesForTeam');
  const [on, setOn] = useState<boolean | null>(null);
  const { busy, error, run } = useAction();
  if (saved.data === null) return null;
  return (
    <Card title="Who may look for files">
      <label className="check">
        <input
          type="checkbox"
          checked={on ?? saved.data}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.checked;
            setOn(next);
            void run(() => call('setCloudFilesForTeam', { on: next })).then((ok) => {
              if (!ok) setOn(!next);
            });
          }}
        />
        Everyone who may change records may search the connected Google Drive and OneDrive
      </label>
      <p className="muted small">
        They can find every file that account can open. Without this, only owners and admins can.
        People who see only their own records never can.
      </p>
      <ErrorNote error={error} />
    </Card>
  );
}

export function OwnAccounts({ can }: { can: Can }) {
  const apps = useLoad<OwnApp[]>('ownApps');
  return (
    <>
      <Header title="Google and Microsoft" />
      <SettingsTabs current="google-microsoft" can={can} />
      <p className="muted">
        For email without a password, your calendar, video links, files, and signing in to SAM. It
        works through an app you make for your own business, so nobody else is in between. Making
        one is free today; prices and rules there can change.
      </p>
      <ErrorNote error={apps.error} />
      {apps.data === null ? (
        <Loading what="your accounts" />
      ) : !can('saveOwnApp') ? (
        <p>This is not possible in the practice copy.</p>
      ) : (
        <>
          {apps.data.map((a) => (
            <ProviderCard key={a.provider} app={a} reload={apps.reload} />
          ))}
          {apps.data.some((a) => a.accounts.some((x) => x.uses.includes('files'))) ? (
            <DriveForTeam />
          ) : null}
        </>
      )}
    </>
  );
}
