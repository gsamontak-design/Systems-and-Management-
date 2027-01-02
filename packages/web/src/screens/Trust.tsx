import { useEffect, useState } from 'react';
import { call, callWithProgress, when, type User } from '../api.js';
import { ActionButton, copyText } from '../kit.js';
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
import { RecordPicker } from './RecordPicker.js';

type Can = (op: string) => boolean;

// ---- What left this Mac ----

interface Left {
  day: string;
  watching: boolean;
  lines: {
    hour: string;
    host: string;
    who: string;
    reason: string;
    ai: boolean;
    times: number;
    sent: number;
    received: number;
  }[];
  aiTimes: number;
  aiApps: { name: string; times: number }[];
  days: string[];
  nothingForAi: boolean;
  owner: boolean;
}

/** "12 KB": small things are never shown as nothing. */
const size = (bytes: number) =>
  bytes < 1000
    ? `${String(bytes)} bytes`
    : bytes < 1_000_000
      ? `${String(Math.round(bytes / 1000))} KB`
      : `${(bytes / 1_000_000).toFixed(1)} MB`;

export function WhatLeft({ can }: { can: Can }) {
  const [day, setDay] = useState<string | null>(null);
  const { data, error, reload } = useLoad<Left>('whatLeft', day === null ? {} : { day });
  return (
    <>
      <Header title="What left this Mac" />
      <SettingsTabs current="what-left" can={can} />
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="the list" />
      ) : (
        <>
          <StrictSwitch on={data.nothingForAi} owner={data.owner} reload={reload} />
          <Card title={`Everything SAM sent or fetched on ${data.day}`}>
            <p>
              {data.aiTimes === 0 && data.aiApps.length === 0 ? (
                <>
                  <Badge tone="good">0</Badge> Nothing went to an AI outside this Mac. SAM’s own AI
                  answers on the Mac itself.
                </>
              ) : (
                <>
                  <Badge tone="warn">{String(data.aiTimes)}</Badge> times something went out for an
                  AI outside this Mac. Each is marked below.
                </>
              )}
            </p>
            {data.aiApps.map((a) => (
              <p key={a.name}>
                {a.name} asked SAM {a.times} {a.times === 1 ? 'time' : 'times'} and was answered.
              </p>
            ))}
            <Field label="Day">
              <select
                value={data.day}
                onChange={(e) => {
                  setDay(e.target.value);
                }}
              >
                {[...new Set([data.day, ...data.days])].map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </Field>
            {data.lines.length === 0 ? (
              <Empty>
                {data.watching
                  ? 'Nothing has left this Mac on this day.'
                  : 'SAM writes this list while the SAM app runs.'}
              </Empty>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Hour</th>
                    <th>To</th>
                    <th>Why</th>
                    <th>Times</th>
                    <th>Sent</th>
                    <th>Received</th>
                  </tr>
                </thead>
                <tbody>
                  {data.lines.map((l) => (
                    <tr key={`${l.hour} ${l.host} ${l.reason} ${String(l.ai)}`}>
                      <td>{when(l.hour)}</td>
                      <td>
                        {l.who}
                        {l.who === l.host ? null : <span className="muted"> {l.host}</span>}
                      </td>
                      <td>
                        {l.reason} {l.ai ? <Badge tone="warn">outside AI</Badge> : null}
                      </td>
                      <td>{l.times}</td>
                      <td>{size(l.sent)}</td>
                      <td>{size(l.received)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted">
              Sizes include what locking the connection takes. Your browser, macOS and programs you
              connect yourself send their own things, which SAM cannot see. SAM also asks for the
              internet address that goes with a name; those questions are not listed.
            </p>
          </Card>
          <PullThePlug />
        </>
      )}
    </>
  );
}

function StrictSwitch({ on, owner, reload }: { on: boolean; owner: boolean; reload: () => void }) {
  return (
    <Card title="Nothing leaves for AI">
      <p>
        <Badge tone={on ? 'good' : 'plain'}>{on ? 'On' : 'Off'}</Badge>{' '}
        {on
          ? 'Web lookup, connected AI apps, apps such as Claude or ChatGPT and an AI on another computer are all refused, and each refusal is in the activity log.'
          : 'Outside AI can be used where you turned it on. Switch this on to refuse all of it at once.'}
      </p>
      {owner ? (
        <ActionButton
          primary={!on}
          label={on ? 'Allow outside AI again' : 'Let nothing leave for AI'}
          run={() => call('setNothingLeaves', { on: !on })}
          done={reload}
          {...(on ? { confirm: 'Allow outside AI again, where it was turned on before?' } : {})}
        />
      ) : (
        <p className="muted">Only the owner can change this.</p>
      )}
    </Card>
  );
}

interface Job {
  name: string;
  ok: boolean;
  ms: number;
  said: string;
}
interface PlugResult {
  at: string;
  model: string;
  jobs: Job[];
  ms: number;
  offline: boolean;
  wentOut: number;
}

const resultText = (r: PlugResult) =>
  [
    `SAM did ${String(r.jobs.filter((j) => j.ok).length)} of ${String(r.jobs.length)} AI jobs without internet, in ${String(Math.round(r.ms / 1000))} seconds.`,
    `${when(r.at)}, on this Mac, with ${r.model}. Connections tried: ${String(r.wentOut)}.`,
    ...r.jobs.map((j) => `${j.ok ? '✓' : '✗'} ${j.name} (${(j.ms / 1000).toFixed(1)} s)`),
  ].join('\n');

/** Turn the Wi-Fi off and watch the AI work. */
function PullThePlug() {
  const state = useLoad<{ network: boolean; ai: boolean; last: PlugResult | null }>('plugState');
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useAction();
  const { reload } = state;
  // The page notices by itself that the Wi-Fi was turned off.
  const waits = state.data?.network === true;
  useEffect(() => {
    if (!waits) return;
    const t = setInterval(reload, 3000);
    return () => {
      clearInterval(t);
    };
  }, [waits, reload]);
  if (state.data === null) return <ErrorNote error={state.error} />;
  const { network, ai, last } = state.data;
  const shown = jobs ?? last?.jobs ?? [];
  return (
    <Card title="Prove it: pull the plug">
      <p>
        Turn the Wi-Fi off and take out any network cable. SAM’s AI then does ten jobs on made-up
        customers. Your own records are not touched.
      </p>
      <p aria-live="polite">
        {network ? (
          <>
            <Badge tone="warn">still connected</Badge> This Mac is on a network. Click the Wi-Fi
            sign at the top of the screen and turn Wi-Fi off.
          </>
        ) : (
          <>
            <Badge tone="good">no internet</Badge> This Mac is on its own now.
          </>
        )}
      </p>
      {ai ? null : <p>The AI on this Mac is not set up yet.</p>}
      <button
        type="button"
        className="primary"
        disabled={busy || network || !ai}
        onClick={() => {
          setJobs([]);
          setCopied(false);
          void run(async () => {
            await callWithProgress<PlugResult, Job[]>('pullThePlug', {}, setJobs);
            reload();
          }).then(() => {
            setJobs(null);
          });
        }}
      >
        {busy ? `Working, job ${String(shown.length + 1)}…` : 'Prove it'}
      </button>
      <ErrorNote error={error} />
      {shown.length === 0 ? null : (
        <ul>
          {shown.map((j) => (
            <li key={j.name}>
              <Badge tone={j.ok ? 'good' : 'bad'}>{j.ok ? 'done' : 'failed'}</Badge> {j.name}{' '}
              <span className="muted">
                {(j.ms / 1000).toFixed(1)} s · {j.said}
              </span>
            </li>
          ))}
        </ul>
      )}
      {last === null || busy ? null : (
        <>
          <p>
            <b>
              {last.jobs.filter((j) => j.ok).length} of {last.jobs.length} jobs in{' '}
              {Math.round(last.ms / 1000)} seconds
            </b>
            {last.offline && last.wentOut === 0
              ? ', with no internet from start to end.'
              : ', but the network came back before the end.'}{' '}
            <span className="muted">{when(last.at)}</span>
          </p>
          <button
            type="button"
            onClick={() => {
              void copyText(resultText(last)).then(() => {
                setCopied(true);
              });
            }}
          >
            {copied ? 'Copied' : 'Copy the result to share'}
          </button>
        </>
      )}
    </Card>
  );
}

// ---- Sealed clients ----

interface Sealed {
  id: string;
  kind: 'contact' | 'company' | 'project';
  recordId: string;
  name: string;
  aiMayRead: boolean;
  people: { id: string; name: string }[];
  createdAt: string;
}
const PAGE = { contact: 'contacts', company: 'companies', project: 'projects' };

export function SealedClients({ can }: { can: Can }) {
  const list = useLoad<Sealed[]>('sealedClients');
  const team = useLoad<User[]>('users');
  const projects = useLoad<{ items: { id: string; name: string }[] }>('projects');
  const [kind, setKind] = useState<Sealed['kind']>('contact');
  const [recordId, setRecordId] = useState('');
  const [people, setPeople] = useState<string[]>([]);
  const [aiMayRead, setAiMayRead] = useState(false);
  const { busy, error, run } = useAction();
  const others = (team.data ?? []).filter((u) => u.role !== 'owner' && u.disabledAt === null);
  return (
    <>
      <Header title="Sealed clients" />
      <SettingsTabs current="sealed" can={can} />
      <p>
        For work you may not share. A sealed client never goes to an AI, a web lookup or an app
        outside SAM, and people who are not on the list don’t find them anywhere in SAM. Each time
        somebody opens a sealed client, it is written in the activity log.
      </p>
      <p className="muted">
        This limits who sees the records. It does not make them legally privileged: ask your lawyer
        what your work needs. Emails, texts and payments still go through your own mail, phone and
        card companies.
      </p>
      <Card title="Seal a client">
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await call('sealClient', { client: { kind, recordId, people, aiMayRead } });
              setRecordId('');
              setPeople([]);
              setAiMayRead(false);
              list.reload();
            });
          }}
        >
          <Field label="What to seal">
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as Sealed['kind']);
                setRecordId('');
              }}
            >
              <option value="contact">A person</option>
              <option value="company">A company and its people</option>
              <option value="project">A project</option>
            </select>
          </Field>
          {kind === 'project' ? (
            <Field label="Project">
              <select
                value={recordId}
                onChange={(e) => {
                  setRecordId(e.target.value);
                }}
              >
                <option value="">Choose…</option>
                {(projects.data?.items ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <RecordPicker
              key={kind}
              type={kind}
              label={kind === 'contact' ? 'Person' : 'Company'}
              value={recordId}
              onChange={setRecordId}
            />
          )}
          <fieldset className="wide">
            <legend>Who may see them, besides you</legend>
            {others.length === 0 ? <p className="muted">There is nobody else yet.</p> : null}
            {others.map((u) => (
              <label key={u.id} className="check">
                <input
                  type="checkbox"
                  checked={people.includes(u.id)}
                  onChange={(e) => {
                    setPeople((old) =>
                      e.target.checked ? [...old, u.id] : old.filter((x) => x !== u.id),
                    );
                  }}
                />{' '}
                {u.name}
              </label>
            ))}
          </fieldset>
          <label className="check wide">
            <input
              type="checkbox"
              checked={aiMayRead}
              onChange={(e) => {
                setAiMayRead(e.target.checked);
              }}
            />{' '}
            SAM’s own AI on this Mac may read them
          </label>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || recordId === ''}>
              Seal
            </button>
          </div>
        </form>
      </Card>
      <ErrorNote error={list.error} />
      {list.data?.length === 0 ? <Empty>No client is sealed.</Empty> : null}
      {(list.data ?? []).map((s) => (
        <Card key={s.id} title={s.name}>
          <p>
            {s.people.length === 0
              ? 'Only you see this.'
              : `You and ${s.people.map((p) => p.name).join(', ')} see this.`}{' '}
            {s.aiMayRead ? 'SAM’s own AI may read it.' : 'No AI may read it.'}
          </p>
          <div className="row">
            <a href={`#/${PAGE[s.kind]}/${s.recordId}`}>Open</a>
            <button
              type="button"
              onClick={() => {
                setKind(s.kind);
                setRecordId(s.recordId);
                setPeople(s.people.map((p) => p.id));
                setAiMayRead(s.aiMayRead);
              }}
            >
              Change
            </button>
            <ActionButton
              label="Take the seal off"
              confirm={`Take the seal off ${s.name}? The team and the AI can see them again.`}
              run={() => call('unsealClient', { id: s.id })}
              done={list.reload}
            />
          </div>
        </Card>
      ))}
    </>
  );
}
