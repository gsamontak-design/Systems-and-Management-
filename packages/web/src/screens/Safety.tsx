import { useState } from 'react';
import { ago, call, when, type User } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import {
  atLocalhost,
  localhostAddress,
  makePasskey,
  passkeysWork,
  signInWithPasskey,
} from '../passkeys.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { SpeakGuide } from './SpeakGuide.js';

// ---- Settings: is the data safe on this Mac? ----

interface SafetyCheck {
  secrets: { encrypted: boolean; problem: string | null; enterAgain: string[] };
  file: { locked: boolean; codeShown: boolean } | null;
  disk: { state: 'on' | 'starting' | 'off' | 'external' | 'unknown'; disk: string | null } | null;
}

function DiskPart({ disk }: { disk: NonNullable<SafetyCheck['disk']> }) {
  const steps = (
    <ol>
      <li>Open the Apple menu and choose System Settings.</li>
      <li>Choose Privacy &amp; Security, then scroll down to FileVault.</li>
      <li>Press Turn On and choose how to unlock the disk if you forget your password.</li>
      <li>
        Keep the recovery key somewhere that is not this Mac. Without it and the password, nobody
        can open the disk, not even Apple.
      </li>
    </ol>
  );
  switch (disk.state) {
    case 'on':
      return (
        <p>
          <Badge tone="good">locked</Badge> FileVault is on: without your password, nobody can read
          this Mac&apos;s disk, SAM&apos;s data included.
        </p>
      );
    case 'starting':
      return (
        <p>
          <Badge tone="warn">almost</Badge> FileVault is locking this Mac&apos;s disk. You can keep
          working; leave the Mac plugged in until it is done.
        </p>
      );
    case 'off':
      return (
        <>
          <p>
            <Badge tone="bad">not locked</Badge> Someone who takes this Mac could read everything on
            it, your customers included. FileVault, part of every Mac, prevents that:
          </p>
          {steps}
        </>
      );
    case 'external':
      return (
        <>
          <p>
            <Badge tone="warn">please check</Badge> SAM&apos;s data is on the disk “{disk.disk}”,
            which FileVault does not cover. To see if it has its own password, open Disk Utility,
            choose the disk and look for the word “Encrypted”.
          </p>
          <p className="muted">
            To add a password: make a backup first, then hold Control, click the disk in Finder and
            choose Encrypt. If Encrypt isn&apos;t in the list, that disk can&apos;t be locked
            without erasing it, so keep SAM&apos;s data on the Mac itself instead.
          </p>
        </>
      );
    case 'unknown':
      return (
        <>
          <p>
            <Badge>not known</Badge> SAM could not find out whether this Mac&apos;s disk is locked.
            To look yourself:
          </p>
          {steps}
        </>
      );
  }
}

function FilePart({
  file,
  reload,
}: {
  file: NonNullable<SafetyCheck['file']>;
  reload: () => void;
}) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <>
      <h3>Your customers and records</h3>
      {file.locked ? (
        <p>
          <Badge tone="good">locked</Badge> SAM&apos;s data file and the backups on this Mac are
          locked with a key in its Keychain. Someone who copies them can&apos;t read them.
        </p>
      ) : (
        <p>
          <Badge tone="warn">not locked</Badge> SAM couldn&apos;t lock its data file yet. Close
          Claude or Codex if they are connected to SAM, then quit SAM and open it again.
        </p>
      )}
      <p className="muted">
        Files you attach to records are not locked by this, only by the disk&apos;s own lock (see
        below).
      </p>
      {!file.locked ? null : code === null ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setCode((await call<{ code: string }>('showRecoveryCode', { password })).code);
              setPassword('');
              reload();
            });
          }}
        >
          <p className="wide">
            {file.codeShown ? null : <Badge tone="bad">do this now</Badge>} The recovery code opens
            your data if this Mac&apos;s Keychain is lost or you move SAM&apos;s folder to another
            Mac. Without the code, nobody can open the data then, not even us.
          </p>
          <Field label="Your password, to see the recovery code">
            <input
              type="password"
              value={password}
              required
              autoComplete="current-password"
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" disabled={busy}>
              Show the recovery code
            </button>
          </div>
        </form>
      ) : (
        <>
          <p role="status">
            Write this down or print it, and keep it somewhere that is not this Mac. Anyone with
            this code and a copy of your data can read it.
          </p>
          <Field label="Recovery code">
            <textarea readOnly rows={3} value={code} />
          </Field>
          <ActionButton label="Copy it" run={() => navigator.clipboard.writeText(code)} />{' '}
          <button
            type="button"
            onClick={() => {
              setCode(null);
            }}
          >
            I saved it
          </button>
        </>
      )}
    </>
  );
}

export function SafetyCard() {
  const loaded = useLoad<SafetyCheck>('safetyCheck');
  if (loaded.data === null) return <ErrorNote error={loaded.error} />;
  const { secrets, disk, file } = loaded.data;
  return (
    <Card title="Is my data safe on this Mac?">
      {file === null ? null : <FilePart file={file} reload={loaded.reload} />}
      <h3>Passwords and keys for your accounts</h3>
      {secrets.encrypted ? (
        <p>
          <Badge tone="good">locked</Badge> The keys for your mailbox, Stripe, texts and other apps
          are locked with a key in this Mac&apos;s Keychain.
        </p>
      ) : (
        <p>
          <Badge tone="warn">not locked</Badge>{' '}
          {secrets.problem ?? 'The keys for your accounts are kept as plain text on this Mac.'}
        </p>
      )}
      {secrets.encrypted && secrets.problem !== null ? (
        <p role="status">{secrets.problem}</p>
      ) : null}
      {secrets.enterAgain.length > 0 ? (
        <p role="status">
          Please enter these again, because this Mac doesn&apos;t have the key that opens them:{' '}
          {secrets.enterAgain.join(', ')}.
        </p>
      ) : null}
      <p className="muted">
        If you restore a copy on another Mac, everything comes back except these keys: connect your
        accounts again there.
      </p>
      <h3>If the Mac is lost or stolen</h3>
      {disk === null ? (
        <p className="muted">SAM can&apos;t check the disk on this computer.</p>
      ) : (
        <DiskPart disk={disk} />
      )}
    </Card>
  );
}

// ---- Team: roles, and who sees what ----

export interface TeamRole {
  id: string;
  name: string;
  builtIn: boolean;
  permissions: string[];
  sees: Sees;
  hiddenFields: string[];
  people: string[];
}
type Sees = 'own' | 'team' | 'all';
interface RolesAnswer {
  roles: TeamRole[];
  fields: { key: string; label: string }[];
}

const SEES: Record<Sees, string> = {
  all: 'Everything',
  team: 'Their own and their team’s',
  own: 'Only their own',
};
const MAY: Record<string, string> = {
  write: 'Add and change records',
  delete: 'Archive and delete',
  send: 'Send emails, texts, quotes and invoices',
  automate: 'Make and change automations',
  configure: 'Change settings and connections',
};
const NEW_ROLE = { name: '', permissions: ['write'], sees: 'all' as Sees, hiddenFields: [] };

export const useRoles = (manages: boolean) => useLoad<RolesAnswer>(manages ? 'roles' : null);

function RoleForm({
  role,
  fields,
  done,
}: {
  role: TeamRole | null;
  fields: RolesAnswer['fields'];
  done: () => void;
}) {
  const [form, setForm] = useState<
    Pick<TeamRole, 'name' | 'permissions' | 'sees' | 'hiddenFields'>
  >(role ?? NEW_ROLE);
  const { busy, error, run } = useAction();
  const flip = (list: string[], v: string, on: boolean) =>
    on ? [...list, v] : list.filter((x) => x !== v);
  const limited = form.sees !== 'all' || form.hiddenFields.length > 0;
  const everywhere = (p: string) => p === 'automate' || p === 'configure';
  return (
    <form
      className="form-grid"
      aria-label={role === null ? 'New role' : `Change the role ${role.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('saveRole', {
            ...(role === null ? {} : { id: role.id }),
            role: {
              name: form.name,
              sees: form.sees,
              hiddenFields: form.hiddenFields,
              permissions: form.permissions.filter(
                (p) => p !== 'read' && !(limited && everywhere(p)),
              ),
            },
          }),
        ).then((ok) => {
          if (ok) done();
        });
      }}
    >
      {role?.builtIn === true ? (
        <p className="muted">
          What {role.name} may do is fixed; choose here what they see. For anything else, make a
          role of your own.
        </p>
      ) : (
        <>
          <Field label="Name of the role">
            <input
              value={form.name}
              required
              maxLength={60}
              placeholder="Sales helper"
              onChange={(e) => {
                setForm({ ...form, name: e.target.value });
              }}
            />
          </Field>
          <fieldset className="wide choices">
            <legend>They may look, and also</legend>
            {Object.entries(MAY).map(([p, text]) => (
              <label key={p} className="check">
                <input
                  type="checkbox"
                  checked={form.permissions.includes(p) && !(limited && everywhere(p))}
                  disabled={limited && everywhere(p)}
                  onChange={(e) => {
                    setForm({
                      ...form,
                      permissions: flip(form.permissions, p, e.target.checked),
                    });
                  }}
                />
                {text}
              </label>
            ))}
            {limited ? (
              <p className="muted">
                Automations and settings reach everything, so they can&apos;t go with a role that
                hides something.
              </p>
            ) : null}
          </fieldset>
        </>
      )}
      <Field label="Which records they see">
        <select
          value={form.sees}
          onChange={(e) => {
            setForm({ ...form, sees: e.target.value as Sees });
          }}
        >
          {Object.entries(SEES).map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </select>
      </Field>
      <fieldset className="wide choices">
        <legend>Hide these fields from them</legend>
        {fields.map((f) => (
          <label key={f.key} className="check">
            <input
              type="checkbox"
              checked={form.hiddenFields.includes(f.key)}
              onChange={(e) => {
                setForm({
                  ...form,
                  hiddenFields: flip(form.hiddenFields, f.key, e.target.checked),
                });
              }}
            />
            {f.label}
          </label>
        ))}
        <p className="muted">
          Hidden everywhere: on screen, in search, reports and exports, and from the AI when they
          ask it. A quote or invoice still shows its own total. Fields that must be filled in
          aren&apos;t listed.
        </p>
      </fieldset>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save role
        </button>
        <button type="button" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Roles of the business's own, and what each role sees. */
export function RolesCard({
  roles,
  changed,
}: {
  roles: ReturnType<typeof useRoles>;
  changed: () => void;
}) {
  const [editing, setEditing] = useState<TeamRole | 'new' | null>(null);
  const after = () => {
    setEditing(null);
    roles.reload();
    changed();
  };
  if (roles.data === null) return <ErrorNote error={roles.error} />;
  const { fields } = roles.data;
  return (
    <Card
      title="Roles"
      actions={
        editing === null ? (
          <button
            type="button"
            onClick={() => {
              setEditing('new');
            }}
          >
            Make a role
          </button>
        ) : undefined
      }
    >
      <p className="muted">
        Owners and admins always see and do everything. For everyone else, a role says what they may
        do and see.
      </p>
      {editing === null ? (
        <table className="table">
          <thead>
            <tr>
              <th>Role</th>
              <th>They see</th>
              <th>Hidden from them</th>
              <th>Who has it</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {roles.data.roles.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{SEES[r.sees]}</td>
                <td>
                  {r.hiddenFields
                    .map((k) => fields.find((f) => f.key === k)?.label)
                    .filter((x) => x !== undefined)
                    .join(', ') || 'Nothing'}
                </td>
                <td>{r.people.join(', ') || 'Nobody yet'}</td>
                <td>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Change the role ${r.name}`}
                    onClick={() => {
                      setEditing(r);
                    }}
                  >
                    Change
                  </button>{' '}
                  {r.builtIn ? null : (
                    <ActionButton
                      label={`Delete ${r.name}`}
                      confirm={`Delete the role ${r.name}?`}
                      run={() => call('deleteRole', { id: r.id })}
                      done={after}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <RoleForm
          key={editing === 'new' ? 'new' : editing.id}
          role={editing === 'new' ? null : editing}
          fields={fields}
          done={after}
        />
      )}
    </Card>
  );
}

function PersonSees({ user, changed }: { user: User; changed: () => void }) {
  const [team, setTeam] = useState(user.team ?? '');
  const { busy, error, run } = useAction();
  const save = (sees: Sees | null, name: string) => {
    void run(() => call('setUserAccess', { id: user.id, access: { sees, team: name } })).then(
      changed,
    );
  };
  const boss = user.role === 'owner' || user.role === 'admin';
  return (
    <tr>
      <td>{user.name}</td>
      <td>
        <input
          aria-label={`Team of ${user.name}`}
          list="team-names"
          value={team}
          maxLength={60}
          placeholder="No team"
          disabled={busy}
          onChange={(e) => {
            setTeam(e.target.value);
          }}
          onBlur={() => {
            if (team.trim() !== (user.team ?? '')) save(user.ownSees ?? null, team);
          }}
        />
        <ErrorNote error={error} />
      </td>
      <td>
        {boss ? (
          SEES.all
        ) : (
          <select
            aria-label={`What ${user.name} sees`}
            value={user.ownSees ?? ''}
            disabled={busy}
            onChange={(e) => {
              save(e.target.value === '' ? null : (e.target.value as Sees), team);
            }}
          >
            <option value="">As their role says</option>
            {Object.entries(SEES).map(([v, text]) => (
              <option key={v} value={v}>
                {text}
              </option>
            ))}
          </select>
        )}
      </td>
    </tr>
  );
}

/** Which records each person sees, and the team they are in. */
export function WhoSeesWhatCard({ users, changed }: { users: User[]; changed: () => void }) {
  const names = [...new Set(users.flatMap((u) => (u.team == null ? [] : [u.team])))];
  return (
    <Card title="Who sees which records">
      <p className="muted">
        Someone&apos;s own records are the contacts, companies, deals, tasks and projects they look
        after and the tickets given to them, with everything on them. A record nobody looks after
        shows only when the customer it belongs to does. Give two people the same team name to let
        them see each other&apos;s.
      </p>
      <datalist id="team-names">
        {names.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Team</th>
            <th>They see</th>
          </tr>
        </thead>
        <tbody>
          {users
            .filter((u) => u.disabledAt === null)
            .map((u) => (
              <PersonSees key={`${u.id} ${u.team ?? ''}`} user={u} changed={changed} />
            ))}
        </tbody>
      </table>
    </Card>
  );
}

// ---- Your sign-in: passkeys and AI apps ----

interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function PasskeyCard() {
  const saved = useLoad<Passkey[]>('passkeys');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('This Mac');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title="Passkeys">
      <p className="muted">
        Sign in with your fingerprint, your phone or a security key instead of typing your password.
        Your password always keeps working too, so losing a passkey never locks you out.
      </p>
      <ErrorNote error={error ?? saved.error} />
      {(saved.data ?? []).length === 0 ? null : (
        <table className="table">
          <thead>
            <tr>
              <th>Passkey</th>
              <th>Added</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {saved.data?.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{when(p.createdAt)}</td>
                <td>{p.lastUsedAt === null ? 'Not yet' : ago(p.lastUsedAt)}</td>
                <td>
                  <ActionButton
                    label={`Remove ${p.name}`}
                    confirm={`Remove the passkey “${p.name}”? You can still sign in with your password.`}
                    run={() => call('removePasskey', { id: p.id })}
                    done={saved.reload}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!passkeysWork() ? (
        <p>This browser can&apos;t use passkeys. Try the newest Safari, Chrome or Edge.</p>
      ) : !atLocalhost() ? (
        <p>
          Browsers only allow passkeys at SAM&apos;s other address.{' '}
          <a href={localhostAddress('#/signin')}>Open SAM there</a>, sign in once more and add it.
        </p>
      ) : adding ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => makePasskey(name, password)).then((ok) => {
              if (!ok) return;
              setPassword('');
              setAdding(false);
              saved.reload();
            });
          }}
        >
          <Field label="A name, so you know which device it is">
            <input
              value={name}
              required
              maxLength={60}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
          <Field label="Your password, to be sure it is you">
            <input
              type="password"
              value={password}
              required
              autoComplete="current-password"
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Continue
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add a passkey
        </button>
      )}
    </Card>
  );
}

/** On the sign-in screen: the other way in. */
export function PasskeySignIn({ onDone }: { onDone: () => void }) {
  const { busy, error, run } = useAction();
  if (!passkeysWork()) return null;
  if (!atLocalhost()) return <a href={localhostAddress('')}>Use a passkey instead</a>;
  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void run(signInWithPasskey).then((ok) => {
            if (ok) onDone();
          });
        }}
      >
        Use a passkey instead
      </button>
      <ErrorNote error={error} />
    </>
  );
}

interface AiConnection {
  id: string;
  name: string;
  userName: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}
interface AiSetup {
  key: string;
  connection: AiConnection;
  setup: { claudeDesktop: string; claudeCode: string; codex: string } | null;
}

const AI_APPS = {
  claudeDesktop: {
    name: 'Claude on this Mac',
    how: 'In Claude, open Settings, then Developer, then Edit Config. Put this text in the file that opens, save it and restart Claude. If the file already has other connections, add only the “sam” part to them.',
  },
  claudeCode: { name: 'Claude Code', how: 'Paste this line in Terminal and press Return.' },
  codex: {
    name: 'Codex',
    how: 'Add this text to the end of the file config.toml in the folder .codex in your home folder.',
  },
} as const;
type AiApp = keyof typeof AI_APPS;

/** Claude or Codex, each with a key of its own that can be stopped. */
export function AiAppsCard() {
  const list = useLoad<AiConnection[]>('aiConnections');
  const [app, setApp] = useState<AiApp>('claudeDesktop');
  const [made, setMade] = useState<AiSetup | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="AI apps outside SAM">
      <p className="muted">
        Let Claude or Codex on this Mac look things up in SAM as you. It sees what you see, and
        every change it asks for waits in SAM until a person approves it. What it reads goes to the
        company behind that app.
      </p>
      <SpeakGuide />
      <ErrorNote error={error ?? list.error} />
      {made !== null ? (
        <>
          <p role="status">
            {AI_APPS[app].name} is almost connected. Copy this now: it holds a private key that SAM
            won&apos;t show again.
          </p>
          {made.setup === null ? (
            <CopyBox label="Private key" value={made.key} />
          ) : (
            <>
              <p>{AI_APPS[app].how}</p>
              <Field label="What to paste">
                <textarea readOnly rows={app === 'claudeCode' ? 4 : 14} value={made.setup[app]} />
              </Field>
              <ActionButton
                label="Copy it"
                run={() => navigator.clipboard.writeText(made.setup?.[app] ?? '')}
              />{' '}
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setMade(null);
              list.reload();
            }}
          >
            I pasted it
          </button>
        </>
      ) : (
        <div className="row">
          <Field label="Which app">
            <select
              value={app}
              onChange={(e) => {
                setApp(e.target.value as AiApp);
              }}
            >
              {Object.entries(AI_APPS).map(([k, a]) => (
                <option key={k} value={k}>
                  {a.name}
                </option>
              ))}
            </select>
          </Field>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setMade(await call<AiSetup>('connectAiApp', { name: AI_APPS[app].name }));
              });
            }}
          >
            Connect an AI app
          </button>
        </div>
      )}
      {(list.data ?? []).length === 0 ? null : (
        <table className="table">
          <thead>
            <tr>
              <th>App</th>
              <th>Whose</th>
              <th>Key starts with</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{c.userName}</td>
                <td>
                  <code>{c.prefix}</code>
                </td>
                <td>{c.lastUsedAt === null ? 'Not yet' : ago(c.lastUsedAt)}</td>
                <td>
                  {c.revokedAt === null ? (
                    <ActionButton
                      label={`Stop ${c.name}`}
                      confirm={`Stop ${c.name} for ${c.userName}? It can’t read SAM any more, starting now.`}
                      run={() => call('stopAiConnection', { id: c.id })}
                      done={list.reload}
                    />
                  ) : (
                    <Badge>stopped</Badge>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
