import { useState } from 'react';
import { call, when } from '../api.js';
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
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;

interface Target {
  id: string;
  name: string;
  kind: 'otlp' | 'webhook';
  url: string;
  topics: string[];
  withNames: boolean;
  sentCount: number;
  failuresInRow: number;
  lastSentAt: string | null;
  lastError: string | null;
  stoppedAt: string | null;
  stoppedReason: string | null;
  secret: string | null;
  hasSignIn: boolean;
}
type Topics = Record<string, string>;

function TargetForm({
  target,
  topics,
  onDone,
  onCancel,
}: {
  target: Target | null;
  topics: Topics;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(target?.name ?? '');
  const [kind, setKind] = useState(target?.kind ?? 'otlp');
  const [url, setUrl] = useState(target?.url ?? '');
  const [chosen, setChosen] = useState<string[]>(target?.topics ?? ['signins', 'problems']);
  const [withNames, setWithNames] = useState(target?.withNames ?? false);
  const [signIn, setSignIn] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title={target === null ? 'Send logs to a tool' : `Change ${target.name}`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('saveLogTarget', {
              ...(target === null ? {} : { id: target.id }),
              target: {
                ...{ name: name.trim(), kind, url: url.trim(), topics: chosen, withNames },
                ...(signIn.trim() === '' ? {} : { authorization: signIn.trim() }),
              },
            }),
          ).then((ok) => {
            if (ok) onDone();
          });
        }}
      >
        <Field label="Name of the tool">
          <input
            required
            value={name}
            placeholder="e.g. Company monitoring"
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="How it takes logs">
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Target['kind']);
            }}
          >
            <option value="otlp">OpenTelemetry (OTLP over HTTP)</option>
            <option value="webhook">A signed post (webhook)</option>
          </select>
        </Field>
        <Field label="Address for logs">
          <input
            type="url"
            required
            value={url}
            placeholder={
              kind === 'otlp' ? 'https://logs.example.com/v1/logs' : 'https://example.com/sam-logs'
            }
            onChange={(e) => {
              setUrl(e.target.value);
            }}
          />
        </Field>
        {kind === 'otlp' ? (
          <Field
            label={
              target?.hasSignIn === true
                ? 'Authorization line (saved; type to replace it)'
                : 'Authorization line, if the tool asks for one'
            }
          >
            <input
              type="password"
              autoComplete="off"
              value={signIn}
              placeholder="Bearer …"
              onChange={(e) => {
                setSignIn(e.target.value);
              }}
            />
          </Field>
        ) : null}
        <fieldset className="choices" style={{ gridColumn: '1 / -1' }}>
          <legend>What to send</legend>
          {Object.entries(topics).map(([key, label]) => (
            <label className="check" key={key}>
              <input
                type="checkbox"
                checked={chosen.includes(key)}
                onChange={(e) => {
                  const on = e.target.checked;
                  setChosen((old) => (on ? [...old, key] : old.filter((t) => t !== key)));
                }}
              />
              {label}
            </label>
          ))}
          <label className="check">
            <input
              type="checkbox"
              checked={withNames}
              onChange={(e) => {
                setWithNames(e.target.checked);
              }}
            />
            Also send names and descriptions
          </label>
          <p className="muted">
            {withNames
              ? 'Descriptions can name your customers. Send them only to a tool you trust with that.'
              : 'Only what kind of thing happened, when, and SAM’s own numbers are sent. No customer or team member is named.'}
          </p>
        </fieldset>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            {target === null ? 'Start sending' : 'Save changes'}
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

function TargetCard({
  target: t,
  topics,
  reload,
  onChange,
}: {
  target: Target;
  topics: Topics;
  reload: () => void;
  onChange: () => void;
}) {
  const [tested, setTested] = useState<{ ok: boolean; error: string | null } | null>(null);
  return (
    <Card title={t.name}>
      <p>
        <Badge tone={t.stoppedAt !== null ? 'bad' : t.failuresInRow > 0 ? 'warn' : 'good'}>
          {t.stoppedAt !== null ? 'stopped' : t.failuresInRow > 0 ? 'trying again' : 'on'}
        </Badge>{' '}
        {t.url}
      </p>
      <p className="muted">
        {t.topics.map((k) => topics[k] ?? k).join(' · ')}
        {t.withNames ? ' · with names and descriptions' : ''}
      </p>
      <p>
        {t.lastSentAt === null
          ? 'Nothing sent yet.'
          : `${String(t.sentCount)} sent, last on ${when(t.lastSentAt)}.`}
      </p>
      {t.lastError === null ? null : (
        <p className="error">
          {t.stoppedReason === null ? '' : `${t.stoppedReason}. `}The last try went wrong:{' '}
          {t.lastError}
        </p>
      )}
      {t.secret === null ? null : (
        <CopyBox label="Secret to check SAM’s signature with" value={t.secret} />
      )}
      {tested === null ? null : (
        <p role="status">
          {tested.ok
            ? 'The tool accepted a test entry.'
            : `The test did not arrive: ${tested.error ?? ''}`}
        </p>
      )}
      <div className="row">
        {t.stoppedAt === null ? null : (
          <ActionButton
            primary
            label={`Start ${t.name} again`}
            run={() => call('restartLogTarget', { id: t.id })}
            done={reload}
          />
        )}
        <ActionButton
          label={`Test ${t.name}`}
          run={async () => {
            setTested(await call('testLogTarget', { id: t.id }));
          }}
        />
        <button type="button" onClick={onChange}>
          Change
        </button>
        <ActionButton
          label={`Remove ${t.name}`}
          confirm={`Stop sending logs to ${t.name} and remove it?`}
          run={() => call('deleteLogTarget', { id: t.id })}
          done={reload}
        />
      </div>
    </Card>
  );
}

/** Where SAM's own log goes, for a team that watches all its programs in one tool. */
export function LogSending({ can }: { can: Can }) {
  const list = useLoad<{ topics: Topics; targets: Target[] }>('logTargets');
  const [editing, setEditing] = useState<Target | 'new' | null>(null);
  return (
    <>
      <Header title="Send logs">
        {editing === null ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            Add a tool
          </button>
        ) : null}
      </Header>
      <SettingsTabs current="logs" can={can} />
      <p className="muted">
        For IT teams that watch all their programs in one place. SAM sends what is written down
        under Activity to that tool, from the moment you add it. The address must be on the internet
        and start with https. If the tool keeps saying no for about a day, SAM stops and tells you.
      </p>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="log sending" />
      ) : (
        <>
          {editing === null ? null : (
            <TargetForm
              key={editing === 'new' ? 'new' : editing.id}
              target={editing === 'new' ? null : editing}
              topics={list.data.topics}
              onDone={() => {
                setEditing(null);
                list.reload();
              }}
              onCancel={() => {
                setEditing(null);
              }}
            />
          )}
          {list.data.targets.length === 0 && editing === null ? (
            <Empty>Logs stay on this computer.</Empty>
          ) : null}
          {list.data.targets.map((t) => (
            <TargetCard
              key={t.id}
              target={t}
              topics={list.data?.topics ?? {}}
              reload={list.reload}
              onChange={() => {
                setEditing(t);
              }}
            />
          ))}
        </>
      )}
    </>
  );
}
