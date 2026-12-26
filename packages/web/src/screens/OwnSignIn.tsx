import { useState } from 'react';
import { call, type User } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { NAMES, OwnFlow, type OwnAccount, type Provider } from './OwnAccounts.js';

/** On the sign-in screen: a button for each company an owner allowed someone to use. */
export function OwnSignInButtons({ onDone }: { onDone: () => void }) {
  const ways = useLoad<Provider[]>('ownLoginWays');
  return ways.data?.map((p) => <OneWay key={p} provider={p} onDone={onDone} />) ?? null;
}

function OneWay({ provider, onDone }: { provider: Provider; onDone: () => void }) {
  const [round, setRound] = useState(0);
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const { busy, error, run } = useAction();
  const finish = async (t: string, typed?: string) => {
    const { state } = await call<{ state: 'waiting' | 'code' | 'in' }>('finishOwnLogin', {
      ticket: t,
      ...(typed === undefined ? {} : { code: typed }),
    });
    if (state === 'in') onDone();
    if (state === 'code') setTicket(t);
    return state !== 'waiting';
  };
  const again = () => {
    setTicket(null);
    setCode('');
    setRound((n) => n + 1);
  };
  if (ticket === null) {
    return (
      <OwnFlow
        key={round}
        provider={provider}
        start={() => call('startOwnLogin', { provider })}
        check={finish}
        onStop={again}
      />
    );
  }
  // Inside the password form, so its own button and no form around it.
  return (
    <>
      <Field label={`${NAMES[provider]} says it is you. Now the 6-digit code from your app`}>
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={busy || code.trim() === ''}
          onClick={() => {
            void run(() => finish(ticket, code));
          }}
        >
          Check the code
        </button>
        <button type="button" className="link" onClick={again}>
          Start again
        </button>
      </div>
    </>
  );
}

interface Allowed {
  ready: Provider[];
  allowed: { userId: string; provider: Provider; used: boolean }[];
}

/** An owner chooses who may sign in to SAM with Google or Microsoft. */
export function OwnSignInCard({ users }: { users: User[] }) {
  const loaded = useLoad<Allowed>('ownSignIns');
  const [after, setAfter] = useState<Allowed | null>(null);
  const { busy, error, run } = useAction();
  const data = after ?? loaded.data;
  if (data === null) return <ErrorNote error={loaded.error} />;
  return (
    <Card title="Google or Microsoft instead of a password">
      <p className="muted">
        Only for someone with a login here and the same email address there. The first time ties
        their login to that one account. Their password and two-step sign-in keep working.
      </p>
      {data.ready.length === 0 ? (
        <Empty>
          First add your own app under <a href="#/google-microsoft">Google and Microsoft</a>. For
          Microsoft, SAM needs your company’s Directory (tenant) ID too.
        </Empty>
      ) : (
        <ul className="plain">
          {users
            .filter((u) => u.disabledAt === null)
            .map((u) => (
              <li key={u.id} className="row">
                <span>
                  {u.name} <span className="muted">{u.email}</span>
                </span>
                {data.ready.map((p) => {
                  const now = data.allowed.find((a) => a.userId === u.id && a.provider === p);
                  return (
                    <label key={p} className="check">
                      <input
                        type="checkbox"
                        aria-label={`${u.name} may sign in with ${NAMES[p]}`}
                        checked={now !== undefined}
                        disabled={busy}
                        onChange={(e) => {
                          const on = e.target.checked;
                          // The tick shows at once; what SAM answers takes its place.
                          setAfter({
                            ...data,
                            allowed: on
                              ? [...data.allowed, { userId: u.id, provider: p, used: false }]
                              : data.allowed.filter((a) => a !== now),
                          });
                          void run(async () => {
                            setAfter(
                              await call('allowOwnSignIn', { userId: u.id, provider: p, on }),
                            );
                          }).then((ok) => {
                            if (!ok) setAfter(data);
                          });
                        }}
                      />
                      {NAMES[p]}
                      {now?.used === true ? <span className="muted">(used)</span> : null}
                    </label>
                  );
                })}
              </li>
            ))}
        </ul>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

interface Known {
  id: string;
  name: string;
  email: string;
}
interface Proposal {
  add: { email: string; name: string }[];
  switchOn: Known[];
  switchOff: Known[];
  members: number;
}

/** Compares the team with a group at Google or Microsoft; the owner decides about each person. */
export function GroupCard({
  users,
  changed,
  add,
}: {
  users: User[];
  changed: () => void;
  /** Fills in the form for a new person. */
  add: (p: { name: string; email: string }) => void;
}) {
  const accounts = useLoad<OwnAccount[]>('groupAccounts');
  const [groups, setGroups] = useState<{
    accountId: string;
    list: { id: string; name: string }[];
  }>();
  const [groupId, setGroupId] = useState('');
  const [found, setFound] = useState<Proposal | null>(null);
  const { busy, error, run } = useAction();
  if (accounts.data === null || accounts.data.length === 0) return null;
  const compare = async (id: string) => {
    setFound(await call('compareWithGroup', { accountId: groups?.accountId, groupId: id }));
  };
  // Someone just added has a login now.
  const without = found?.add.filter((p) => !users.some((u) => u.email === p.email)) ?? [];
  const line = (u: Known, disabled: boolean) => (
    <li key={u.id}>
      {u.name} <span className="muted">{u.email}</span>{' '}
      <ActionButton
        label={`Switch ${disabled ? 'off' : 'on'} ${u.name}`}
        {...(disabled
          ? { confirm: `Switch off the login of ${u.name}? They are signed out at once.` }
          : {})}
        run={() => call('disableUser', { id: u.id, disabled })}
        done={() => {
          changed();
          void run(() => compare(groupId));
        }}
      />
    </li>
  );
  return (
    <Card title="Compare with a company group">
      <p className="muted">
        SAM reads who is in a group at Google or Microsoft and proposes changes. Nothing changes
        until you press a button.
      </p>
      <div className="row">
        {accounts.data.map((a) => (
          <button
            key={a.id}
            type="button"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setFound(null);
                setGroupId('');
                setGroups({
                  accountId: a.id,
                  list: await call('companyGroups', { accountId: a.id }),
                });
              });
            }}
          >
            Show the groups of {a.email}
          </button>
        ))}
      </div>
      {groups === undefined ? null : (
        <Field label="Group">
          <select
            value={groupId}
            onChange={(e) => {
              const id = e.target.value;
              setGroupId(id);
              setFound(null);
              if (id !== '') void run(() => compare(id));
            }}
          >
            <option value="">Choose a group</option>
            {groups.list.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <ErrorNote error={error} />
      {found === null ? null : (
        <>
          <p role="status">
            {found.members === 1 ? '1 person' : `${String(found.members)} people`} in this group.
            {without.length + found.switchOn.length + found.switchOff.length === 0
              ? ' Your team here matches.'
              : ''}
          </p>
          {without.length === 0 ? null : (
            <>
              <h3>In the group, without a login here</h3>
              <ul className="plain">
                {without.map((p) => (
                  <li key={p.email}>
                    {p.name} <span className="muted">{p.email}</span>{' '}
                    <button
                      type="button"
                      onClick={() => {
                        add(p);
                      }}
                    >
                      Fill in {p.email} below
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {found.switchOn.length === 0 ? null : (
            <>
              <h3>In the group, but switched off here</h3>
              <ul className="plain">{found.switchOn.map((u) => line(u, false))}</ul>
            </>
          )}
          {found.switchOff.length === 0 ? null : (
            <>
              <h3>With a login here, but not in the group</h3>
              <ul className="plain">{found.switchOff.map((u) => line(u, true))}</ul>
            </>
          )}
        </>
      )}
    </Card>
  );
}
