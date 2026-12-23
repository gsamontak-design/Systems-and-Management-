import { useState } from 'react';
import { call, type JsonSchema } from '../api.js';
import { BRANCH_OPS, type BranchOp } from '../flow.js';
import { ActionButton } from '../kit.js';
import { ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { SettingsForm } from './SettingsForm.js';

interface Account {
  id: string;
  app: string;
  name: string;
  connected: boolean;
}
interface AppKind {
  app: string;
  label: string;
  fields: { key: string; label: string; secret: boolean; placeholder?: string }[];
}

/** On Connections, under an app: its further accounts, for steps that choose between them. */
export function MoreAccounts({ app }: { app: AppKind }) {
  const list = useLoad<Account[]>('appAccounts');
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const action = useAction();
  const mine = (list.data ?? []).filter((a) => a.app === app.app);
  return (
    <div className="more-accounts">
      {mine.length === 0 ? null : (
        <ul className="plain">
          {mine.map((a) => (
            <li key={a.id} className="row spread">
              <span>{a.name}</span>
              <ActionButton
                label={`Remove ${a.name}`}
                confirm={`Remove the ${app.label} account “${a.name}”?`}
                run={() => call('removeAppAccount', { id: a.id })}
                done={list.reload}
              />
            </li>
          ))}
        </ul>
      )}
      {form === null ? (
        <button
          type="button"
          className="link small"
          onClick={() => {
            setForm({});
          }}
        >
          Add another {app.label} account
        </button>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            const { accountName, ...settings } = form;
            void action
              .run(() => call('addAppAccount', { app: app.app, name: accountName ?? '', settings }))
              .then((ok) => {
                if (!ok) return;
                setForm(null);
                list.reload();
              });
          }}
        >
          <Field label="What you call this account">
            <input
              required
              maxLength={60}
              placeholder="Leeds office"
              value={form.accountName ?? ''}
              onChange={(e) => {
                setForm({ ...form, accountName: e.target.value });
              }}
            />
          </Field>
          {app.fields.map((f) => (
            <Field key={f.key} label={`${f.label} for this account`}>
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
              Save this account
            </button>
            <button
              type="button"
              onClick={() => {
                setForm(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error ?? list.error} />
    </div>
  );
}

interface Login {
  value: string;
  rules: { op: BranchOp; compare?: string; account: string }[];
  otherwise?: string;
}

/** A step's settings, with "which account" when its app has more than one. */
export function AppStepFields({
  action,
  schema,
  params,
  disabled,
  onChange,
}: {
  action: string;
  schema: JsonSchema;
  params: Record<string, unknown>;
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const app = action.split('_')[0] ?? '';
  const accounts = useLoad<Account[]>('appAccounts');
  const mine = (accounts.data ?? []).filter((a) => a.app === app);
  const { login: _login, ...others } = schema.properties ?? {};
  const { login: saved, ...rest } = params;
  const login = saved as Login | undefined;
  const set = (next: Login | undefined) => {
    onChange(next === undefined ? rest : { ...rest, login: next });
  };
  const first = mine[0]?.id ?? 'main';
  const pick = (label: string, value: string, change: (id: string) => void, none?: string) => (
    <select
      aria-label={label}
      disabled={disabled}
      value={value}
      onChange={(e) => {
        change(e.target.value);
      }}
    >
      {none === undefined ? null : <option value="">{none}</option>}
      <option value="main">The first account</option>
      {mine.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name}
        </option>
      ))}
      {value === '' || value === 'main' || mine.some((a) => a.id === value) ? null : (
        <option value={value}>An account that is gone</option>
      )}
    </select>
  );
  return (
    <>
      <SettingsForm
        schema={{ ...schema, properties: others }}
        value={rest}
        disabled={disabled}
        onChange={(next) => {
          onChange(login === undefined ? next : { ...next, login });
        }}
      />
      {mine.length === 0 && login === undefined ? null : (
        <fieldset className="choices" disabled={disabled}>
          <legend>Which account</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={login !== undefined}
              onChange={(e) => {
                set(
                  e.target.checked
                    ? { value: '', rules: [{ op: 'equals', compare: '', account: first }] }
                    : undefined,
                );
              }}
            />
            Choose the account for each person
          </label>
          {login === undefined ? null : (
            <>
              <Field label="Look at">
                <input
                  placeholder="{{custom.branch}}"
                  value={login.value}
                  onChange={(e) => {
                    set({ ...login, value: e.target.value });
                  }}
                />
              </Field>
              {login.rules.map((r, i) => {
                const n = String(i + 1);
                const change = (patch: Partial<Login['rules'][number]>) => {
                  set({
                    ...login,
                    rules: login.rules.map((x, k) => (k === i ? { ...x, ...patch } : x)),
                  });
                };
                return (
                  <div className="row" key={i}>
                    <select
                      aria-label={`How to compare for account ${n}`}
                      value={r.op}
                      onChange={(e) => {
                        change({ op: e.target.value as BranchOp });
                      }}
                    >
                      {BRANCH_OPS.map(([op, words]) => (
                        <option key={op} value={op}>
                          {words}
                        </option>
                      ))}
                    </select>
                    {r.op === 'is_empty' || r.op === 'not_empty' ? null : (
                      <input
                        aria-label={`Value for account ${n}`}
                        value={r.compare ?? ''}
                        onChange={(e) => {
                          change({ compare: e.target.value });
                        }}
                      />
                    )}
                    {pick(`Account ${n}`, r.account, (id) => {
                      change({ account: id });
                    })}
                    {login.rules.length === 1 ? null : (
                      <button
                        type="button"
                        className="link"
                        aria-label={`Remove account line ${n}`}
                        onClick={() => {
                          set({ ...login, rules: login.rules.filter((_, k) => k !== i) });
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                );
              })}
              <button
                type="button"
                className="small"
                onClick={() => {
                  set({
                    ...login,
                    rules: [...login.rules, { op: 'equals', compare: '', account: first }],
                  });
                }}
              >
                Add a line
              </button>
              <div className="field">
                <span>For everyone else</span>
                {pick(
                  'Account for everyone else',
                  login.otherwise ?? '',
                  (id) => {
                    const { otherwise: _old, ...more } = login;
                    set(id === '' ? more : { ...more, otherwise: id });
                  },
                  'Stop and tell me',
                )}
              </div>
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
