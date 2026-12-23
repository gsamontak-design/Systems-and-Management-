import { useEffect, useState, type ReactNode } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import type { ToolRule } from './AgentTools.js';
import { AutomationTabs } from './AutomationData.js';

type Can = (op: string) => boolean;

interface Schedule {
  every: 'hour' | 'day' | 'weekday' | 'week' | 'month';
  at?: string;
  weekday?: number;
  dayOfMonth?: number;
}
type LimitName = 'rounds' | 'changes' | 'minutes' | 'records';
interface AgentForm {
  name: string;
  goal: string;
  tools: Record<string, 'ask' | 'allow'>;
  helpers: string[];
  limits: Record<LimitName, number>;
  schedule: Schedule | null;
}
type RunStatus = 'running' | 'done' | 'stopped' | 'failed';
export interface Agent extends AgentForm {
  id: string;
  memory: string;
  runs: string | null;
  nextRunAt: string | null;
  lastRun: { status: RunStatus; startedAt: string } | null;
}
interface Step {
  at: string;
  kind: 'looked' | 'changed' | 'asked' | 'refused' | 'handed' | 'app';
  text: string;
  state?: string;
  result?: string | null;
}
interface Run {
  id: string;
  parentId: string | null;
  startedBy: 'person' | 'schedule' | 'automation' | 'agent';
  startedByName: string | null;
  status: RunStatus;
  answer: string | null;
  steps: Step[];
  startedAt: string;
}
interface Ready {
  key: string;
  about: string;
  agent: Partial<AgentForm>;
}

const STATUS: Record<RunStatus, [string, string]> = {
  running: ['Working now', 'warn'],
  done: ['Finished', 'good'],
  stopped: ['Stopped early', 'warn'],
  failed: ['Went wrong', 'bad'],
};
const StatusBadge = ({ status }: { status: RunStatus }) => (
  <Badge tone={STATUS[status][1]}>{STATUS[status][0]}</Badge>
);

const NEW: AgentForm = {
  name: '',
  goal: '',
  tools: { create_task: 'allow' },
  helpers: [],
  limits: { rounds: 10, changes: 5, minutes: 10, records: 5 },
  schedule: null,
};

/** Every AI agent, and ready-made ones to start from. */
export function Agents({ can }: { can: Can }) {
  const agents = useLoad<Agent[]>('aiAgents');
  const ready = useLoad<Ready[]>('readyAgents');
  const [form, setForm] = useState<{ key: string; start: AgentForm } | null>(null);
  return (
    <>
      <Header title="AI agents">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setForm({ key: 'new', start: NEW });
          }}
        >
          New agent
        </button>
      </Header>
      <AutomationTabs current="agents" can={can} />
      <p className="muted">
        An agent works towards a goal by itself, when you press “Run now” or on a schedule. It looks
        things up in SAM and makes only the changes you allow. It never sends anything to a
        customer.
      </p>
      {form === null ? null : (
        <Card title="New agent">
          <AgentEditor
            key={form.key}
            start={form.start}
            submit="Save agent"
            onCancel={() => {
              setForm(null);
            }}
            onSubmit={async (agent) => {
              const saved = await call<Agent>('saveAiAgent', { agent });
              go(`/agents/${saved.id}`);
            }}
          />
        </Card>
      )}
      <ErrorNote error={agents.error ?? ready.error} />
      <Card title="Your agents">
        {agents.data === null ? (
          <Loading what="agents" />
        ) : agents.data.length === 0 ? (
          <Empty>No agents yet. Start from a ready-made one below, or make your own.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Runs</th>
                <th>Last time</th>
              </tr>
            </thead>
            <tbody>
              {agents.data.map((a) => (
                <tr key={a.id}>
                  <td>
                    <a href={`#/agents/${a.id}`}>{a.name}</a>
                  </td>
                  <td>{a.runs ?? 'When you press Run now'}</td>
                  <td>
                    {a.lastRun === null ? (
                      'Not yet'
                    ) : (
                      <>
                        {when(a.lastRun.startedAt)} <StatusBadge status={a.lastRun.status} />
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Ready-made agents">
        <p className="muted">Pick one, change what you like, then save it.</p>
        <ul className="list">
          {ready.data?.map((r) => (
            <li key={r.key} className="row between">
              <span>
                <strong>{r.agent.name}</strong>
                <br />
                <span className="muted small">{r.about}</span>
              </span>
              <button
                type="button"
                aria-label={`Start from ${r.agent.name ?? ''}`}
                onClick={() => {
                  setForm({ key: r.key, start: { ...NEW, ...r.agent } });
                  window.scrollTo({ top: 0 });
                }}
              >
                Start from this
              </button>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

const LIMITS: [LimitName, string, number, number][] = [
  ['rounds', 'Rounds of thinking', 1, 30],
  ['changes', 'Changes it may make or ask for', 0, 50],
  ['records', 'Contacts it may change', 1, 50],
  ['minutes', 'Minutes it may take', 1, 60],
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function AgentEditor({
  start,
  id,
  submit,
  onSubmit,
  onCancel,
}: {
  start: AgentForm;
  id?: string;
  submit: string;
  onSubmit: (agent: AgentForm) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [form, setForm] = useState(start);
  const rules = useLoad<ToolRule[]>('aiToolRules');
  const others = useLoad<Agent[]>('aiAgents');
  const { busy, error, run } = useAction();
  const set = (patch: Partial<AgentForm>) => {
    setForm((old) => ({ ...old, ...patch }));
  };
  const tools = rules.data?.filter((t) => t.forAgents) ?? [];
  const helpers = others.data?.filter((a) => a.id !== id) ?? [];
  const setTool = (key: string, rule: string) => {
    const next = { ...form.tools };
    if (rule === 'ask' || rule === 'allow') next[key] = rule;
    else Reflect.deleteProperty(next, key);
    set({ tools: next });
  };
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSubmit(form));
      }}
    >
      <Field label="Agent name">
        <input
          required
          maxLength={60}
          value={form.name}
          onChange={(e) => {
            set({ name: e.target.value });
          }}
        />
      </Field>
      <div className="wide">
        <Field label="Its goal, in your own words">
          <textarea
            required
            minLength={10}
            rows={5}
            placeholder="Find the open deals nobody is following up, and add a task for each."
            value={form.goal}
            onChange={(e) => {
              set({ goal: e.target.value });
            }}
          />
        </Field>
      </div>
      <fieldset className="wide choices agent-tools">
        <legend>What it may do</legend>
        <p className="muted small">
          It can always look things up. “Ask me first” puts the change in Approvals.
        </p>
        <div className="grid3">
          {tools.map((t) => (
            <Field key={t.key} label={t.app === null ? t.label : `${t.app}: ${t.label}`}>
              <select
                disabled={t.rule === 'never'}
                value={t.rule === 'never' ? '' : (form.tools[t.key] ?? '')}
                onChange={(e) => {
                  setTool(t.key, e.target.value);
                }}
              >
                <option value="">{t.rule === 'never' ? 'Switched off for all AI' : 'No'}</option>
                <option value="ask">Ask me first</option>
                {t.mayAllow && (t.rule === 'allow' || form.tools[t.key] === 'allow') ? (
                  <option value="allow">
                    {t.rule === 'allow' ? 'Go ahead' : 'Go ahead (now asks, by your rules)'}
                  </option>
                ) : null}
              </select>
            </Field>
          ))}
        </div>
      </fieldset>
      {helpers.length === 0 ? null : (
        <fieldset className="wide choices">
          <legend>Agents it may hand work to</legend>
          {helpers.map((h) => (
            <label key={h.id} className="check">
              <input
                type="checkbox"
                checked={form.helpers.includes(h.id)}
                onChange={(e) => {
                  set({
                    helpers: e.target.checked
                      ? [...form.helpers, h.id]
                      : form.helpers.filter((x) => x !== h.id),
                  });
                }}
              />
              {h.name}
            </label>
          ))}
          <p className="muted small">
            They use their own tools, and everything they do counts towards this agent's limits.
          </p>
        </fieldset>
      )}
      <fieldset className="wide choices">
        <legend>Limits for each run</legend>
        <div className="grid3">
          {LIMITS.map(([key, label, min, max]) => (
            <Field key={key} label={`${label} (up to ${String(max)})`}>
              <input
                type="number"
                required
                min={min}
                max={max}
                value={form.limits[key]}
                onChange={(e) => {
                  set({ limits: { ...form.limits, [key]: Number(e.target.value) } });
                }}
              />
            </Field>
          ))}
        </div>
      </fieldset>
      <ScheduleFields
        value={form.schedule}
        onChange={(schedule) => {
          set({ schedule });
        }}
      />
      <ErrorNote error={error ?? rules.error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || rules.data === null}>
          {submit}
        </button>
        {onCancel === undefined ? null : (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function ScheduleFields({
  value,
  onChange,
}: {
  value: Schedule | null;
  onChange: (s: Schedule | null) => void;
}) {
  return (
    <>
      <Field label="When it runs">
        <select
          value={value?.every ?? ''}
          onChange={(e) => {
            const every = e.target.value as Schedule['every'] | '';
            onChange(
              every === ''
                ? null
                : {
                    every,
                    at: value?.at ?? '09:00',
                    ...(every === 'week' ? { weekday: value?.weekday ?? 1 } : {}),
                    ...(every === 'month' ? { dayOfMonth: value?.dayOfMonth ?? 1 } : {}),
                  },
            );
          }}
        >
          <option value="">Only when I press Run now</option>
          <option value="hour">Every hour</option>
          <option value="day">Every day</option>
          <option value="weekday">Every weekday</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
        </select>
      </Field>
      {value?.every === 'week' ? (
        <Field label="Day of the week">
          <select
            value={value.weekday ?? 1}
            onChange={(e) => {
              onChange({ ...value, weekday: Number(e.target.value) });
            }}
          >
            {DAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {value?.every === 'month' ? (
        <Field label="Day of the month (1 to 28)">
          <input
            type="number"
            min={1}
            max={28}
            required
            value={value.dayOfMonth ?? 1}
            onChange={(e) => {
              onChange({ ...value, dayOfMonth: Number(e.target.value) });
            }}
          />
        </Field>
      ) : null}
      {value === null ? null : (
        <Field label={value.every === 'hour' ? 'Minutes past the hour (as 00:MM)' : 'Time of day'}>
          <input
            type="time"
            required
            value={value.at ?? '09:00'}
            onChange={(e) => {
              onChange({ ...value, at: e.target.value });
            }}
          />
        </Field>
      )}
    </>
  );
}

/** One agent: run it, see its results, read and edit its notes, and change it. */
export function AgentPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ agent: Agent; runs: Run[] }>('aiAgent', { id });
  const [editing, setEditing] = useState(false);
  const { reload } = data;
  const working = data.data?.runs[0]?.status === 'running';
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [working, reload]);
  const page = (title: string, children: ReactNode, actions?: ReactNode) => (
    <>
      <Header title={title}>{actions}</Header>
      <AutomationTabs current="agents" can={can} />
      <ErrorNote error={data.error} />
      {children}
    </>
  );
  if (data.data === null) return page('AI agent', <Loading what="the agent" />);
  const { agent, runs } = data.data;
  return page(
    agent.name,
    <>
      <p className="pre">{agent.goal}</p>
      <p className="muted">
        {agent.runs === null
          ? 'Runs when you press Run now.'
          : `Runs ${agent.runs}.${agent.nextRunAt === null ? '' : ` Next time: ${when(agent.nextRunAt)}.`}`}
      </p>
      {editing ? (
        <Card title="Change this agent">
          <AgentEditor
            id={id}
            start={{
              name: agent.name,
              goal: agent.goal,
              tools: agent.tools,
              helpers: agent.helpers,
              limits: agent.limits,
              schedule: agent.schedule,
            }}
            submit="Save changes"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (next) => {
              await call('saveAiAgent', { id, agent: next });
              setEditing(false);
              reload();
            }}
          />
        </Card>
      ) : null}
      <Card title="Results">
        {runs.length === 0 ? <Empty>It has not run yet.</Empty> : null}
        <ul className="list">
          {runs.map((r, i) => (
            <li key={r.id}>
              <RunView run={r} open={i === 0} />
            </li>
          ))}
        </ul>
      </Card>
      <NotesCard key={agent.memory} agent={agent} done={reload} />
      <Card title="Delete this agent">
        <p className="muted">Its results and notes go too. What it changed in SAM stays.</p>
        <ActionButton
          label="Delete agent"
          confirm={`Delete “${agent.name}” with its results and notes?`}
          run={() => call('deleteAiAgent', { id })}
          done={() => {
            go('/agents');
          }}
        />
      </Card>
    </>,
    <>
      <button
        type="button"
        onClick={() => {
          setEditing(true);
        }}
      >
        Change
      </button>
      {working ? (
        <span role="status">Working…</span>
      ) : (
        <ActionButton
          primary
          label="Run now"
          run={() => call('runAiAgent', { id })}
          done={reload}
        />
      )}
    </>,
  );
}

const STARTED: Record<Run['startedBy'], (name: string | null) => string> = {
  person: (name) => `started by ${name ?? 'someone'}`,
  schedule: () => 'on its schedule',
  automation: () => 'by an automation',
  agent: (name) => `asked by the agent ${name ?? ''}`,
};
const KIND: Record<Step['kind'], [string, string]> = {
  looked: ['Looked', 'plain'],
  changed: ['Done', 'good'],
  asked: ['Asked you', 'warn'],
  refused: ['Not allowed', 'bad'],
  handed: ['Handed over', 'plain'],
  app: ['Other app', 'plain'],
};
const DECIDED: Record<string, string> = {
  applied: 'You said yes',
  declined: 'You said no',
  failed: 'Could not be done',
};

function RunView({ run, open }: { run: Run; open: boolean }) {
  return (
    <details open={open}>
      <summary>
        {when(run.startedAt)}, {STARTED[run.startedBy](run.startedByName)}{' '}
        <StatusBadge status={run.status} />
      </summary>
      {run.answer === null ? null : (
        <p className="pre" aria-label="What it said">
          {run.answer}
        </p>
      )}
      {run.steps.length === 0 ? (
        <p className="muted small">
          {run.status === 'running' ? 'Thinking…' : 'It did nothing in this run.'}
        </p>
      ) : (
        <ul className="list" aria-label="What it did">
          {run.steps.map((s, i) => (
            <li key={i}>
              <Badge tone={KIND[s.kind][1]}>{KIND[s.kind][0]}</Badge> {s.text}{' '}
              {s.state === 'waiting' ? (
                <a href="#/approvals">Answer it in Approvals</a>
              ) : s.state === undefined ? null : (
                <span className="muted small">{DECIDED[s.state] ?? ''}</span>
              )}
              {s.result === undefined || s.result === null ? null : (
                <blockquote className="pre small">{s.result}</blockquote>
              )}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function NotesCard({ agent, done }: { agent: Agent; done: () => void }) {
  const [notes, setNotes] = useState(agent.memory);
  return (
    <Card title="What it remembers">
      <p className="muted">
        Notes the agent keeps for its next runs. You can change them, add your own or clear them.
      </p>
      <Field label="Its notes">
        <textarea
          rows={5}
          maxLength={4000}
          value={notes}
          onChange={(e) => {
            setNotes(e.target.value);
          }}
        />
      </Field>
      <ActionButton
        label="Save notes"
        run={() => call('saveAiAgentNotes', { id: agent.id, notes })}
        done={done}
      />
    </Card>
  );
}

/** Which of the named agents an automation step uses; none means it follows its own goal. */
export function AgentPicker({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (id: string | undefined) => void;
}) {
  const agents = useLoad<Agent[]>('aiAgents');
  // Someone who may only look at automations can't list the agents: say no more than needed.
  if (agents.data === null || (agents.data.length === 0 && value === '')) return null;
  const known = agents.data.some((a) => a.id === value);
  return (
    <Field label="Which agent">
      <select
        disabled={disabled}
        value={value}
        onChange={(e) => {
          onChange(e.target.value === '' ? undefined : e.target.value);
        }}
      >
        <option value="">Just for this step, with the goal below</option>
        {value !== '' && !known ? <option value={value}>An agent that is gone</option> : null}
        {agents.data.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    </Field>
  );
}
