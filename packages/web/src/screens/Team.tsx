import { useState } from 'react';
import { call, when, type TwoStepStatus, type User } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { useTeam } from '../owners.js';
import { SignatureCard } from './EmailExtras.js';
import { LanguageCard } from './Language.js';
import { AiAppsCard, PasskeyCard, RolesCard, useRoles, WhoSeesWhatCard } from './Safety.js';
import { GroupCard, OwnSignInCard } from './OwnSignIn.js';
import { TerritoriesCard } from './Territories.js';
import { AwayBadge, AwayCard } from './Work.js';

const ROLES: Record<string, string> = {
  owner: 'Owner: everything, including the team',
  admin: 'Admin: everything except ownership',
  staff: 'Staff: day-to-day work, no automations or settings',
  viewer: 'Viewer: can look, cannot change',
};

export function Team({ me }: { me: User }) {
  const manages = me.role === 'owner' || me.role === 'admin';
  const users = useLoad<User[]>(manages ? 'users' : null);
  const roles = useRoles(manages);
  const own = roles.data?.roles.filter((r) => !r.builtIn) ?? [];
  const [form, setForm] = useState({ name: '', email: '', role: 'staff', password: '' });
  const action = useAction();
  return (
    <>
      <Header title="Team" />
      <ErrorNote error={action.error ?? users.error} />
      {manages ? (
        <>
          <Card title="People">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Last signed in</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {users.data?.map((u) => (
                  <tr key={u.id}>
                    <td>
                      {u.name} {u.disabledAt === null ? null : <Badge tone="bad">disabled</Badge>}{' '}
                      {u.twoStepOn === true ? <Badge tone="good">two-step</Badge> : null}{' '}
                      <AwayBadge user={u} />
                    </td>
                    <td>{u.email}</td>
                    <td>
                      <select
                        aria-label={`Role for ${u.name}`}
                        value={u.roleId ?? u.role}
                        disabled={u.id === me.id}
                        onChange={(e) => {
                          void action
                            .run(() =>
                              call('updateUser', { id: u.id, patch: { role: e.target.value } }),
                            )
                            .then(() => {
                              users.reload();
                              roles.reload();
                            });
                        }}
                      >
                        {Object.keys(ROLES).map((r) => (
                          <option key={r}>{r}</option>
                        ))}
                        {own.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>{when(u.lastLoginAt)}</td>
                    <td>
                      {u.id === me.id ? null : (
                        <button
                          type="button"
                          className="link"
                          onClick={() => {
                            void action
                              .run(() =>
                                call('disableUser', { id: u.id, disabled: u.disabledAt === null }),
                              )
                              .then(users.reload);
                          }}
                        >
                          {u.disabledAt === null ? 'Disable' : 'Enable'}
                        </button>
                      )}
                      {u.id !== me.id && u.twoStepOn === true ? (
                        <ActionButton
                          label={`Reset two-step for ${u.name}`}
                          confirm={`Turn off two-step sign-in for ${u.name}? Use this when they lost their phone and recovery codes. They sign in with their password and set it up again.`}
                          run={() => call('resetTwoStep', { id: u.id })}
                          done={users.reload}
                        />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <RolesCard roles={roles} changed={users.reload} />
          <WhoSeesWhatCard users={users.data ?? []} changed={users.reload} />
          <LeadSharing />
          <TerritoriesCard />
          {me.role === 'owner' ? <OwnSignInCard users={users.data ?? []} /> : null}
          {me.role === 'owner' ? (
            <GroupCard
              users={users.data ?? []}
              changed={users.reload}
              add={(p) => {
                setForm({ ...form, ...p });
                document.querySelector<HTMLInputElement>('#first-password')?.focus();
              }}
            />
          ) : null}
          <Card title="Add someone">
            <form
              className="form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                void action
                  .run(() => call('createUser', { user: form }))
                  .then((ok) => {
                    if (ok) setForm({ name: '', email: '', role: 'staff', password: '' });
                    users.reload();
                  });
              }}
            >
              <Field label="Name">
                <input
                  value={form.name}
                  onChange={(e) => {
                    setForm({ ...form, name: e.target.value });
                  }}
                  required
                />
              </Field>
              <Field label="Email">
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => {
                    setForm({ ...form, email: e.target.value });
                  }}
                  required
                />
              </Field>
              <Field label="Role">
                <select
                  aria-label="New person's role"
                  value={form.role}
                  onChange={(e) => {
                    setForm({ ...form, role: e.target.value });
                  }}
                >
                  {Object.entries(ROLES).map(([r, text]) => (
                    <option key={r} value={r}>
                      {text}
                    </option>
                  ))}
                  {own.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}: your own role
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="First password (they can change it)">
                <input
                  id="first-password"
                  type="password"
                  minLength={10}
                  value={form.password}
                  onChange={(e) => {
                    setForm({ ...form, password: e.target.value });
                  }}
                  required
                  autoComplete="new-password"
                />
              </Field>
              <div className="row">
                <button type="submit" className="primary" disabled={action.busy}>
                  Add person
                </button>
              </div>
            </form>
          </Card>
        </>
      ) : null}
      <AwayCard manages={manages} saved={users.reload} />
      <ChangePassword />
      <TwoStepCard canRequire={me.role === 'owner'} />
    </>
  );
}

/** Your own sign-in: password and two-step sign-in (open to everyone on the team). */
export function YourSignIn({
  mustSetUp,
  can,
  onChange,
}: {
  mustSetUp: boolean;
  can: (op: string) => boolean;
  onChange: () => void;
}) {
  return (
    <>
      <Header title="Your sign-in" />
      {mustSetUp ? (
        <p role="status">
          Your business asks everyone to use two-step sign-in. Set it up below to carry on.
        </p>
      ) : null}
      <TwoStepCard canRequire={false} onChange={onChange} />
      <ChangePassword />
      {mustSetUp ? null : <PasskeyCard />}
      {mustSetUp ? null : <AiAppsCard />}
      {can('saveSignature') && !mustSetUp ? <SignatureCard /> : null}
      {mustSetUp ? null : <LanguageCard />}
      {mustSetUp ? null : <AwayCard />}
    </>
  );
}

/** Two-step sign-in with an authenticator app: set up, recovery codes, turn off. */
function TwoStepCard({ canRequire, onChange }: { canRequire: boolean; onChange?: () => void }) {
  const status = useLoad<TwoStepStatus>('twoStepStatus');
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, run } = useAction();
  if (status.data === null) return <Loading what="two-step sign-in" />;
  const s = status.data;
  const after = () => {
    setCode('');
    setPassword('');
    status.reload();
    onChange?.();
  };
  return (
    <Card title="Two-step sign-in">
      <p className="muted">
        After your password, SAM asks for a 6-digit code from an authenticator app on your phone
        (like Google Authenticator, Microsoft Authenticator or 1Password), so a stolen password
        alone can&apos;t get in.
      </p>
      {codes !== null ? (
        <>
          <p role="status">
            Two-step sign-in is on. Save these recovery codes somewhere safe: each one gets you in
            once if you lose your phone. They won&apos;t be shown again.
          </p>
          <ul aria-label="Recovery codes">
            {codes.map((c) => (
              <li key={c}>
                <code>{c}</code>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => {
              setCodes(null);
              after();
            }}
          >
            I saved them
          </button>
        </>
      ) : s.on ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => call('turnOffTwoStep', code === '' ? { password } : { code })).then(
              (ok) => {
                if (ok) after();
              },
            );
          }}
        >
          <p>
            <Badge tone="good">on</Badge> {s.recoveryCodesLeft} recovery codes left.
          </p>
          <Field label="To turn it off: a code from your app">
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
              }}
            />
          </Field>
          <Field label="Or your password">
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" disabled={busy || (code === '' && password === '')}>
              Turn off two-step sign-in
            </button>
          </div>
        </form>
      ) : setup !== null ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await call<{ recoveryCodes: string[] }>('confirmTwoStep', { code });
              setSetup(null);
              setCodes(r.recoveryCodes);
            });
          }}
        >
          <p>1. In your authenticator app, add an account and type this key (or paste the link).</p>
          <CopyBox label="Key" value={setup.secret.replace(/(.{4})(?=.)/g, '$1 ')} />
          <CopyBox label="Setup link" value={setup.uri} />
          <Field label="2. Type the 6-digit code the app shows">
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Turn on
            </button>
            <button
              type="button"
              onClick={() => {
                void run(() => call('turnOffTwoStep')).then(() => {
                  setSetup(null);
                  after();
                });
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
            className="primary"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setSetup(await call<{ secret: string; uri: string }>('startTwoStep'));
              });
            }}
          >
            Set up two-step sign-in
          </button>
        </div>
      )}
      <ErrorNote error={error ?? status.error} />
      {canRequire ? (
        <label className="check">
          <input
            type="checkbox"
            checked={s.requiredForEveryone}
            disabled={busy}
            onChange={(e) => {
              const required = e.target.checked;
              void run(() => call('setTwoStepRequired', { required })).then(status.reload);
            }}
          />
          Everyone on the team must use two-step sign-in
        </label>
      ) : null}
    </Card>
  );
}

function ChangePassword() {
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <Card title="Your password">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => call('changePassword', { currentPassword, newPassword })).then((ok) => {
            setDone(ok);
            if (ok) {
              setCurrent('');
              setNew('');
            }
          });
        }}
      >
        <Field label="Current password">
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => {
              setCurrent(e.target.value);
            }}
            required
            autoComplete="current-password"
          />
        </Field>
        <Field label="New password (10 or more characters)">
          <input
            type="password"
            minLength={10}
            value={newPassword}
            onChange={(e) => {
              setNew(e.target.value);
            }}
            required
            autoComplete="new-password"
          />
        </Field>
        <ErrorNote error={error} />
        {done ? <p className="muted">Password changed.</p> : null}
        <div className="row">
          <button type="submit" disabled={busy}>
            Change password
          </button>
        </div>
      </form>
    </Card>
  );
}

/** Who new leads from forms, chat, bookings and email go to, in turn. */
function LeadSharing() {
  const team = useTeam();
  const rotation = useLoad<{ userIds: string[] }>('leadRotation');
  const [picked, setPicked] = useState<string[] | null>(null);
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const chosen = picked ?? rotation.data?.userIds ?? [];
  return (
    <Card title="Share out new leads">
      <p className="muted">
        New people who fill in a form, start a chat, book or email you get an owner, in turn from
        the people ticked here. Tick nobody to leave new leads without an owner.
      </p>
      <div className="row">
        {team.members.map((m) => (
          <label key={m.id} className="check">
            <input
              type="checkbox"
              checked={chosen.includes(m.id)}
              onChange={(e) => {
                setSaved(false);
                setPicked(
                  e.target.checked ? [...chosen, m.id] : chosen.filter((id) => id !== m.id),
                );
              }}
            />
            Give leads to {m.name}
          </label>
        ))}
      </div>
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={action.busy || picked === null}
          onClick={() => {
            void action
              .run(() => call('saveLeadRotation', { userIds: chosen }))
              .then((ok) => {
                if (ok) {
                  setPicked(null);
                  setSaved(true);
                  rotation.reload();
                }
              });
          }}
        >
          Save lead sharing
        </button>
        {saved ? <span role="status">Saved.</span> : null}
      </div>
      <ErrorNote error={action.error ?? rotation.error} />
    </Card>
  );
}
