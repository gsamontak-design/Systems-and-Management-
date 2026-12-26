import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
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
import { AutomationTabs } from './AutomationData.js';

type Can = (op: string) => boolean;

export interface ToolRule {
  key: string;
  label: string;
  rule: 'ask' | 'allow' | 'never';
  mayAllow: boolean;
  forAgents: boolean;
  app: string | null;
  description: string | null;
}
export const RULE_WORDS: Record<ToolRule['rule'], string> = {
  ask: 'Always ask',
  allow: 'Allow',
  never: 'Never',
};

/** One choice per tool: always ask, allow or never. */
function RuleTable({ rules, can, done }: { rules: ToolRule[]; can: Can; done: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <>
      <ErrorNote error={error} />
      <table className="table">
        <thead>
          <tr>
            <th>What</th>
            <th>Rule</th>
          </tr>
        </thead>
        <tbody>
          {rules.map((t) => (
            <tr key={t.key}>
              <td>
                {t.label}
                {t.description === null || t.description === '' ? null : (
                  <>
                    <br />
                    <span className="muted small">
                      {t.app} says: “{t.description}”
                    </span>
                  </>
                )}
              </td>
              <td>
                <select
                  aria-label={`Rule for ${t.label}`}
                  value={t.rule}
                  disabled={busy || !can('setAiToolRule')}
                  onChange={(e) => {
                    void run(() =>
                      call('setAiToolRule', { tool: t.key, rule: e.target.value }),
                    ).then(done);
                  }}
                >
                  {(['ask', 'allow', 'never'] as const)
                    .filter((r) => r !== 'allow' || t.mayAllow)
                    .map((r) => (
                      <option key={r} value={r}>
                        {RULE_WORDS[r]}
                      </option>
                    ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** What any AI in SAM may do at most. */
export function AiRules({ can }: { can: Can }) {
  const rules = useLoad<ToolRule[]>('aiToolRules');
  const own = rules.data?.filter((t) => t.app === null);
  return (
    <>
      <Header title="What the AI may do" />
      <AutomationTabs current="ai-rules" can={can} />
      <p className="muted">
        These rules hold for every AI in SAM. The chat and AI apps such as Claude always ask you
        first, whatever you choose here; “Allow” lets your agents and automations go ahead when they
        are set up to. Anything that sends, deletes or touches money can only ask, or never. Ask SAM
        can use your connected apps too: with “Allow” it may look something up there straight away,
        as long as it has not read anything else yet, and it always says what it sent.
      </p>
      <ErrorNote error={rules.error} />
      <Card title="Changes in SAM">
        {own === undefined ? (
          <Loading what="rules" />
        ) : (
          <RuleTable rules={own} can={can} done={rules.reload} />
        )}
        <p className="muted small">
          Emails and texts are not in this list because the AI can only draft them: a person or an
          automation you made sends them.
        </p>
      </Card>
    </>
  );
}

interface Skill {
  id: string;
  name: string;
  useWhen: string;
  instructions: string;
}
const SKILL_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Name of the skill', required: true, placeholder: 'Refunds' },
  {
    key: 'useWhen',
    label: 'Use it for',
    required: true,
    placeholder: 'a customer asks for a refund or a return',
  },
  {
    key: 'instructions',
    label: 'How you do it',
    type: 'textarea',
    required: true,
    placeholder: 'Offer an exchange first. Refunds are fine within 14 days with the receipt.',
  },
];

/** The owner's way of doing jobs, for the assistant and the agents. */
export function AiSkills({ can }: { can: Can }) {
  const skills = useLoad<Skill[]>('aiSkills');
  const [editing, setEditing] = useState<Skill | 'new' | null>(null);
  const close = () => {
    setEditing(null);
  };
  return (
    <>
      <Header title="AI skills">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setEditing('new');
          }}
        >
          New skill
        </button>
      </Header>
      <AutomationTabs current="ai-skills" can={can} />
      <p className="muted">
        Write down once how you like a job done. Ask SAM and your agents follow it whenever a
        request shares its words with the skill's name and what it is for.
      </p>
      {editing === null ? null : (
        <Card title={editing === 'new' ? 'New skill' : `Change ${editing.name}`}>
          <SpecForm
            key={editing === 'new' ? 'new' : editing.id}
            specs={SKILL_FIELDS}
            initial={
              editing === 'new'
                ? {}
                : {
                    name: editing.name,
                    useWhen: editing.useWhen,
                    instructions: editing.instructions,
                  }
            }
            submit="Save skill"
            onCancel={close}
            onSubmit={async (skill) => {
              await call('saveAiSkill', editing === 'new' ? { skill } : { skill, id: editing.id });
              close();
              skills.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={skills.error} />
      <Card title="Your skills">
        {skills.data === null ? <Loading what="skills" /> : null}
        {skills.data?.length === 0 ? <Empty>No skills yet.</Empty> : null}
        <ul className="list">
          {skills.data?.map((s) => (
            <li key={s.id} className="row between">
              <span>
                <strong>{s.name}</strong> <span className="muted small">for: {s.useWhen}</span>
                <br />
                <span className="pre">{s.instructions}</span>
              </span>
              <span className="row">
                <button
                  type="button"
                  aria-label={`Change ${s.name}`}
                  onClick={() => {
                    setEditing(s);
                  }}
                >
                  Change
                </button>
                <ActionButton
                  label={`Delete ${s.name}`}
                  confirm={`Delete the skill “${s.name}”?`}
                  run={() => call('deleteAiSkill', { id: s.id })}
                  done={skills.reload}
                />
              </span>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

interface ConnectedApp {
  id: string;
  name: string;
  address: string;
  program: boolean;
  checkedAt: string | null;
  error: string | null;
  tools: ToolRule[];
}

/** Other apps the agents can use, and what they may do there. */
export function ConnectedApps({ can }: { can: Can }) {
  const apps = useLoad<ConnectedApp[]>('connectedApps');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Connected apps">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setAdding(true);
          }}
        >
          Connect an app
        </button>
      </Header>
      <AutomationTabs current="ai-apps" can={can} />
      <p className="notice" role="note">
        <strong>What the AI sends to a connected app leaves this computer.</strong> The rest of SAM
        keeps your data here; an app you connect gets whatever an agent sends it. So everything
        starts as “Always ask”: a request waits in Approvals, where you see exactly what would be
        sent. Only things that just look something up can be set to “Allow”.
      </p>
      {adding ? (
        <ConnectForm
          close={() => {
            setAdding(false);
          }}
          done={apps.reload}
        />
      ) : null}
      <ErrorNote error={apps.error} />
      {apps.data === null ? <Loading what="apps" /> : null}
      {apps.data?.length === 0 ? (
        <Empty>
          No apps connected. Many apps offer an “MCP server”: look for that word in their help.
        </Empty>
      ) : null}
      {apps.data?.map((a) => (
        <Card
          key={a.id}
          title={a.name}
          actions={
            <span className="row">
              <ActionButton
                label={`Check ${a.name} again`}
                run={() => call('refreshConnectedApp', { id: a.id })}
                done={apps.reload}
              />
              <ActionButton
                label={`Disconnect ${a.name}`}
                confirm={`Disconnect “${a.name}”? Agents can no longer use it.`}
                run={() => call('removeConnectedApp', { id: a.id })}
                done={apps.reload}
              />
            </span>
          }
        >
          <p className="muted small">
            {a.program ? 'A program on this computer' : 'On the internet'}: {a.address}
            {a.checkedAt === null ? null : ` · checked ${when(a.checkedAt)}`}
          </p>
          <p>
            {a.error === null ? (
              <Badge tone="good">Connected</Badge>
            ) : (
              <>
                <Badge tone="bad">Not working</Badge> {a.error}
              </>
            )}
          </p>
          {a.tools.length === 0 ? (
            <Empty>It has nothing an agent can use.</Empty>
          ) : (
            <RuleTable rules={a.tools} can={can} done={apps.reload} />
          )}
          <p className="muted small">
            To use it, open an agent and choose what it may do with {a.name}. “Allow” only goes
            ahead before the agent has read anything else in SAM; after that it still asks.
          </p>
        </Card>
      ))}
    </>
  );
}

function ConnectForm({ close, done }: { close: () => void; done: () => void }) {
  const [kind, setKind] = useState<'web' | 'program'>('web');
  const [v, setV] = useState({ name: '', url: '', token: '', command: '', args: '' });
  const { busy, error, run } = useAction();
  const text = (key: keyof typeof v) => ({
    value: v[key],
    onChange: (e: { target: { value: string } }) => {
      const { value } = e.target;
      setV((old) => ({ ...old, [key]: value }));
    },
  });
  const args = v.args.split('\n').filter((l) => l.trim() !== '');
  return (
    <Card title="Connect an app">
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          const app =
            kind === 'web'
              ? {
                  name: v.name,
                  url: v.url,
                  ...(v.token.trim() === '' ? {} : { token: v.token }),
                }
              : { name: v.name, command: v.command.trim(), args, confirmed: true };
          if (
            kind === 'program' &&
            !window.confirm(
              `SAM will run this program on your computer, now and whenever an agent uses it:\n\n${[v.command.trim(), ...args].join('\n')}\n\nIt can do anything you can do on this computer. Only go on if you trust who made it.`,
            )
          ) {
            return;
          }
          void run(() => call('connectApp', { app })).then((ok) => {
            if (!ok) return;
            close();
            done();
          });
        }}
      >
        <Field label="App name">
          <input required maxLength={60} placeholder="My shop" {...text('name')} />
        </Field>
        <Field label="Where it is">
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value === 'program' ? 'program' : 'web');
            }}
          >
            <option value="web">A web address</option>
            <option value="program">A program on this computer</option>
          </select>
        </Field>
        {kind === 'web' ? (
          <>
            <Field label="Its address">
              <input required type="url" placeholder="https://" {...text('url')} />
            </Field>
            <Field label="Access token, if the app gave you one">
              <input type="password" autoComplete="off" {...text('token')} />
            </Field>
          </>
        ) : (
          <>
            <Field label="Program to run">
              <input required placeholder="npx" {...text('command')} />
            </Field>
            <div className="wide">
              <Field label="What to give it, one part per line">
                <textarea rows={3} {...text('args')} />
              </Field>
            </div>
            <p className="muted small">
              A program you run here can do anything you can do on this computer, and may send
              things on. Only add one from people you trust.
            </p>
          </>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
          <button type="button" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}
