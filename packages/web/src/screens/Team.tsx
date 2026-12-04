import { useState } from 'react';
import { call, when, type User } from '../api.js';
import { Badge, Card, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { useTeam } from '../owners.js';

const ROLES: Record<string, string> = {
  owner: 'Owner: everything, including the team',
  admin: 'Admin: everything except ownership',
  staff: 'Staff: day-to-day work, no automations or settings',
  viewer: 'Viewer: can look, cannot change',
};

export function Team({ me }: { me: User }) {
  const manages = me.role === 'owner' || me.role === 'admin';
  const users = useLoad<User[]>(manages ? 'users' : null);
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
                      {u.name} {u.disabledAt === null ? null : <Badge tone="bad">disabled</Badge>}
                    </td>
                    <td>{u.email}</td>
                    <td>
                      <select
                        aria-label={`Role for ${u.name}`}
                        value={u.role}
                        disabled={u.id === me.id}
                        onChange={(e) => {
                          void action
                            .run(() =>
                              call('updateUser', { id: u.id, patch: { role: e.target.value } }),
                            )
                            .then(users.reload);
                        }}
                      >
                        {Object.keys(ROLES).map((r) => (
                          <option key={r}>{r}</option>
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
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <LeadSharing />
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
                </select>
              </Field>
              <Field label="First password (they can change it)">
                <input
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
      <ChangePassword />
    </>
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
