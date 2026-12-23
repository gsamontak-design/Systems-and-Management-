import { useState } from 'react';
import { call, type User } from '../api.js';
import { CopyBox } from '../kit.js';
import { Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;
export type KeyAccess = 'events' | 'read' | 'change';

interface Example {
  title: string;
  text: string;
  method: string;
  path: string;
  body?: Record<string, unknown>;
  repeat?: string;
}
interface ApiAbout {
  parts: Record<string, string>;
  perMinute: number;
  examples: Example[];
}

/** Makes a key: what it may do, for whom, and which parts of SAM it reaches. */
export function NewKey({ can, onMade }: { can: Can; onMade: () => void }) {
  const about = useLoad<ApiAbout>('apiGuide');
  const people = useLoad<User[]>(can('users') ? 'users' : null);
  const [name, setName] = useState('');
  const [access, setAccess] = useState<KeyAccess>('events');
  const [userId, setUserId] = useState('');
  const [some, setSome] = useState(false);
  const [parts, setParts] = useState<string[]>([]);
  const [maySend, setMaySend] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const reaches = access !== 'events';
  return (
    <Card title="New key" actions={<a href="#/api-guide">How to use a key</a>}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const r = await call<{ key: string }>('createApiKey', {
              name: name.trim(),
              access,
              ...(reaches && userId !== '' ? { userId } : {}),
              ...(reaches && some ? { parts } : {}),
              ...(access === 'change' ? { maySend } : {}),
            });
            setMade(r.key);
            setName('');
            onMade();
          });
        }}
      >
        <Field label="Key name">
          <input
            placeholder="e.g. Website"
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        <Field label="What it may do">
          <select
            value={access}
            onChange={(e) => {
              setAccess(e.target.value as KeyAccess);
            }}
          >
            <option value="events">Only send people and events to SAM</option>
            <option value="read">Read what is in SAM</option>
            <option value="change">Read and change what is in SAM</option>
          </select>
        </Field>
        {reaches && (people.data ?? []).length > 1 ? (
          <Field label="It sees and does what this person may">
            <select
              value={userId}
              onChange={(e) => {
                setUserId(e.target.value);
              }}
            >
              <option value="">You</option>
              {(people.data ?? [])
                .filter((u) => u.disabledAt === null)
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </select>
          </Field>
        ) : null}
        {reaches ? (
          <div className="wide">
            <label className="check">
              <input
                type="checkbox"
                checked={some}
                onChange={(e) => {
                  setSome(e.target.checked);
                }}
              />
              Only some parts of SAM
            </label>
            {some
              ? Object.entries(about.data?.parts ?? {})
                  .filter(([key]) => key !== 'events' || access === 'change')
                  .map(([key, label]) => (
                    <label className="check" key={key}>
                      <input
                        type="checkbox"
                        checked={parts.includes(key)}
                        onChange={(e) => {
                          const on = e.target.checked;
                          setParts((old) => (on ? [...old, key] : old.filter((p) => p !== key)));
                        }}
                      />
                      {label}
                    </label>
                  ))
              : null}
            {access === 'change' ? (
              <label className="check">
                <input
                  type="checkbox"
                  checked={maySend}
                  onChange={(e) => {
                    setMaySend(e.target.checked);
                  }}
                />
                It may also send to customers and change automations
              </label>
            ) : null}
          </div>
        ) : null}
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Make key
          </button>
        </div>
      </form>
      {made === null ? null : (
        <CopyBox label="Your new key (copy it now, it won't be shown again)" value={made} />
      )}
    </Card>
  );
}

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The example as a command for the Terminal. */
export function curl(base: string, e: Example): string {
  return [
    `curl ${e.method === 'GET' ? '' : `-X ${e.method} `}${quote(base + e.path)}`,
    `  -H 'Authorization: Bearer YOUR_KEY'`,
    ...(e.repeat === undefined ? [] : [`  -H 'Idempotency-Key: ${e.repeat}'`]),
    ...(e.body === undefined
      ? []
      : [`  -H 'Content-Type: application/json'`, `  -d ${quote(JSON.stringify(e.body))}`]),
  ].join(' \\\n');
}

function CopyCommand({ title, text }: { title: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={`Copy: ${title}`}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
        });
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

/** How to read and change SAM from another program, with examples that work as they are. */
export function ApiGuidePage({ can }: { can: Can }) {
  const about = useLoad<ApiAbout>('apiGuide');
  const base = window.location.origin;
  return (
    <>
      <Header title="Use SAM from other programs">
        <a className="button" href="/v1/openapi.json" download="sam-api.json">
          Download the API file
        </a>
      </Header>
      <SettingsTabs current="keys" can={can} />
      <Card title="Before you start">
        <ol className="guide-steps">
          <li>
            Make a key under <a href="#/keys">API keys</a>. Give it no more than the program needs.
          </li>
          <li>Put the key in place of YOUR_KEY in the examples.</li>
          <li>Run the program on this computer. SAM does not answer other computers here.</li>
        </ol>
        <p className="muted">
          A key stands for a person. It sees the records and fields that person sees, and stops when
          they can no longer sign in. Passwords, connections, other keys, the team and approvals
          always need a person.
        </p>
      </Card>
      <ErrorNote error={about.error} />
      {about.data === null ? (
        <Loading what="examples" />
      ) : (
        <>
          {about.data.examples.map((e) => (
            <Card
              key={e.title}
              title={e.title}
              actions={<CopyCommand title={e.title} text={curl(base, e)} />}
            >
              <p>{e.text}</p>
              <pre className="code">{curl(base, e)}</pre>
            </Card>
          ))}
          <Card title="Good to know">
            <ul className="guide-steps">
              <li>
                Every answer has “data”. Lists also have “next”: ask again with after= and that
                value until it is empty.
              </li>
              <li>
                When something is wrong the answer has “error” with a code and a sentence that says
                what to do.
              </li>
              <li>
                A key can make {String(about.data.perMinute)} requests a minute. After that SAM asks
                the program to wait.
              </li>
              <li>
                The API file is in the OpenAPI format. Most tools for developers can open it and
                show every address and field.
              </li>
              <li>
                Each change made with a key is written down under Activity, with the key’s name.
              </li>
            </ul>
          </Card>
        </>
      )}
    </>
  );
}
