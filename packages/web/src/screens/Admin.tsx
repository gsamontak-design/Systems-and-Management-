import { useState } from 'react';
import { call, when, type Pipeline } from '../api.js';
import { say } from '../language.js';
import { ActionButton, CopyBox, SpecForm, Tabs, type FieldSpec } from '../kit.js';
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
import { FilterBuilder } from './ContactTools.js';
import { NewKey, type KeyAccess } from './ApiGuide.js';
import { OwnAddress } from './OwnAddress.js';
import { ProgressRules } from './Suggestions.js';

type Can = (op: string) => boolean;

export function SettingsTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'settings', label: say('Business and connections') },
        { path: 'connect', label: say('All connections'), show: can('connectables') },
        {
          path: 'google-microsoft',
          label: say('Google and Microsoft'),
          show: can('ownApps'),
        },
        { path: 'packs', label: say('Starter packs'), show: can('starterPacks') },
        { path: 'browser-add-on', label: say('Browser add-on'), show: can('addonKeys') },
        { path: 'copies', label: say('Copies and old data'), show: can('awayBackup') },
        { path: 'updates', label: say('Updates'), show: can('updates') },
        { path: 'what-left', label: say('What left this Mac'), show: can('whatLeft') },
        { path: 'clients-see', label: say('What clients see'), show: can('portalAbout') },
        { path: 'night', label: say('Night work'), show: can('nightWork') },
        { path: 'rehearsal', label: say('Rehearsal'), show: can('startRehearsal') },
        { path: 'ai-lessons', label: say('What the AI learned'), show: can('aiLessons') },
        { path: 'ai-receipts', label: say('AI receipts'), show: can('aiReceipts') },
        { path: 'sealed', label: say('Sealed clients'), show: can('sealedClients') },
        { path: 'places', label: say('Your places'), show: can('branches') },
        { path: 'pipelines', label: say('Pipelines'), show: can('createPipeline') },
        { path: 'scoring', label: say('Lead scoring'), show: can('createScoreRule') },
        { path: 'ai', label: say('AI control'), show: can('aiStopped') },
        { path: 'ai-chat', label: say('AI chat'), show: can('aiMemories') },
        { path: 'ai-reach', label: say('Ask from anywhere'), show: can('aiReach') },
        {
          path: 'outside',
          label: say('Phones and other computers'),
          show: can('outsideMine'),
        },
        { path: 'keys', label: say('API keys'), show: can('apiKeys') },
        { path: 'hooks', label: say('Webhooks'), show: can('inboundWebhooks') },
        {
          path: 'other-programs',
          label: say('Zapier, Make and n8n'),
          show: can('inboundWebhooks'),
        },
        { path: 'logs', label: say('Send logs'), show: can('logTargets') },
      ]}
    />
  );
}

// ---------------------------------------------------------------- Website relay

interface RelayState {
  connected: boolean;
  url?: string;
  address?: string;
  /** The business's own web address, when links use one. */
  own?: string;
}

/** Connects SAM to the website relay, which takes visits, forms and chats while the Mac sleeps. */
export function RelayCard({ can }: { can: Can }) {
  const state = useLoad<RelayState>('relay');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [haveSite, setHaveSite] = useState(false);
  const [siteId, setSiteId] = useState('');
  const [pullKey, setPullKey] = useState('');
  const [changing, setChanging] = useState(false);
  const { busy, error, run } = useAction();
  if (state.data === null) return <Loading what="website connection" />;
  const s = state.data;
  return (
    <Card title="Website connection">
      <p className="muted">
        The relay is a small free service on Cloudflare that takes form entries, chats, bookings,
        email opens and webhooks while this computer is off. SAM collects them every minute.
      </p>
      {s.connected && !changing ? (
        <>
          <p>
            <Badge tone="good">connected</Badge> {s.url}
          </p>
          {s.address === undefined ? null : (
            <CopyBox label="Your public address" value={s.address} />
          )}
          <button
            type="button"
            onClick={() => {
              setChanging(true);
            }}
          >
            Change
          </button>
          {can('setOwnAddress') ? <OwnAddress own={s.own} changed={state.reload} /> : null}
        </>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('connectRelay', {
                url: url.trim(),
                ...(haveSite
                  ? { siteId: siteId.trim(), pullKey: pullKey.trim() }
                  : { adminToken: token.trim() }),
              }),
            ).then((ok) => {
              if (ok) {
                setChanging(false);
                state.reload();
              }
            });
          }}
        >
          <Field label="Relay address">
            <input
              type="url"
              required
              placeholder="https://sam-relay.example.workers.dev"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
              }}
            />
          </Field>
          {haveSite ? (
            <>
              <Field label="Site ID">
                <input
                  required
                  value={siteId}
                  onChange={(e) => {
                    setSiteId(e.target.value);
                  }}
                />
              </Field>
              <Field label="Pull key">
                <input
                  type="password"
                  required
                  value={pullKey}
                  onChange={(e) => {
                    setPullKey(e.target.value);
                  }}
                />
              </Field>
            </>
          ) : (
            <Field label="Relay admin token">
              <input
                type="password"
                required
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                }}
              />
            </Field>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={haveSite}
              onChange={(e) => {
                setHaveSite(e.target.checked);
              }}
            />
            I already have a site ID and pull key
          </label>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Connect website
            </button>
            {changing ? (
              <button
                type="button"
                onClick={() => {
                  setChanging(false);
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- API keys

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  access: KeyAccess;
  parts: string[] | null;
  maySend: boolean;
}

const MAY: Record<KeyAccess, string> = {
  events: 'send people and events',
  read: 'read',
  change: 'read and change',
};

export function ApiKeys({ can }: { can: Can }) {
  const list = useLoad<ApiKey[]>('apiKeys');
  return (
    <>
      <Header title="API keys" />
      <SettingsTabs current="keys" can={can} />
      <p className="muted">
        A key lets your website, shop or another program send people and events to SAM, or read and
        change what is in it. Each key is shown once; stop a key any time.
      </p>
      <NewKey can={can} onMade={list.reload} />
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="keys" />
      ) : list.data.length === 0 ? (
        <Empty>No keys yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Starts with</th>
              <th>May</th>
              <th>Last used</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td>
                  <code>{k.prefix}…</code>
                </td>
                <td>
                  {MAY[k.access]}
                  {k.parts === null ? '' : ', some parts'}
                  {k.maySend ? ', send to customers' : ''}
                </td>
                <td>{k.lastUsedAt === null ? 'never' : when(k.lastUsedAt)}</td>
                <td>
                  <Badge tone={k.revokedAt === null ? 'good' : 'bad'}>
                    {k.revokedAt === null ? 'active' : 'stopped'}
                  </Badge>
                </td>
                <td>
                  {k.revokedAt === null ? (
                    <ActionButton
                      label={`Stop ${k.name}`}
                      confirm={`Stop the key "${k.name}"? Anything using it stops working.`}
                      run={() => call('revokeApiKey', { id: k.id })}
                      done={list.reload}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Webhooks

interface Hook {
  id: string;
  name: string;
  eventType: string;
  secret: string;
  disabledAt: string | null;
}

/** Whether automations answer webhooks that come through the online relay, too. */
function RelayReplies({ on, can, changed }: { on: boolean; can: Can; changed: () => void }) {
  return (
    <Card title="Replies through the website relay">
      <p>
        <Badge tone={on ? 'good' : 'plain'}>{on ? 'on' : 'off'}</Badge>{' '}
        {on
          ? 'While this computer is awake, a service that posts through the relay gets the answer your automation chose.'
          : 'A service that posts through the relay always gets the relay’s usual answer.'}
      </p>
      <p className="muted">
        When this is on and an automation has the step, SAM stays in touch with the relay, starting
        within a minute. The service waits up to 8 seconds, and some give up sooner. While this
        computer is off, asleep or offline it gets the usual answer, and SAM still takes the post in
        later.
      </p>
      <p className="muted">
        Staying in touch uses most of what Cloudflare gives free in a day. That is fine for one
        business on the relay. With a second one doing the same it runs out, and then the whole
        relay, forms too, stops until midnight UTC.
      </p>
      {can('setHookReplies') ? (
        <ActionButton
          label={on ? 'Switch replies off' : 'Switch replies on'}
          run={() => call('setHookReplies', { on: !on })}
          done={changed}
        />
      ) : (
        <p className="muted">Only the owner can change this.</p>
      )}
    </Card>
  );
}

export function Webhooks({ can }: { can: Can }) {
  const list = useLoad<{ hooks: Hook[]; relayAddress: string | null; relayReplies: boolean }>(
    'inboundWebhooks',
  );
  const [adding, setAdding] = useState(false);
  const base = list.data?.relayAddress ?? window.location.origin;
  return (
    <>
      <Header title="Webhooks">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setAdding(true);
          }}
        >
          New webhook
        </button>
      </Header>
      <SettingsTabs current="hooks" can={can} />
      <p className="muted">
        A webhook is an address another service (a shop, a booking tool) posts to. Each post becomes
        an event in SAM that automations can start from. Posts must be signed with the secret:
        header <code>X-SAM-Signature: sha256=…</code>.
        {list.data?.relayAddress === null
          ? ' Connect the website relay in Settings so services on the internet can reach it.'
          : ''}{' '}
        An automation can choose the answer the service gets with the step “Reply to a webhook”.
      </p>
      {list.data?.relayAddress == null ? null : (
        <RelayReplies on={list.data.relayReplies} can={can} changed={list.reload} />
      )}
      {adding ? (
        <Card title="New webhook">
          <SpecForm
            specs={HOOK_FIELDS}
            initial={{ eventType: 'shop.order_placed' }}
            submit="Make webhook"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (hook) => {
              await call('createInboundWebhook', { hook });
              setAdding(false);
              list.reload();
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="webhooks" />
      ) : list.data.hooks.length === 0 ? (
        <Empty>No webhooks yet.</Empty>
      ) : (
        list.data.hooks.map((h) => (
          <Card key={h.id} title={h.name}>
            <p>
              Becomes the event <code>{h.eventType}</code>{' '}
              <Badge tone={h.disabledAt === null ? 'good' : 'bad'}>
                {h.disabledAt === null ? 'on' : 'off'}
              </Badge>
            </p>
            <CopyBox label={`${h.name} address`} value={`${base}/hooks/${h.id}`} />
            <CopyBox label={`${h.name} secret`} value={h.secret} />
            <ActionButton
              label={h.disabledAt === null ? `Turn off ${h.name}` : `Turn on ${h.name}`}
              run={() =>
                call('setInboundWebhookDisabled', { id: h.id, disabled: h.disabledAt === null })
              }
              done={list.reload}
            />
          </Card>
        ))
      )}
    </>
  );
}

const HOOK_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Webhook name', required: true },
  { key: 'eventType', label: 'Event it becomes (like shop.order_placed)', required: true },
];

// ---------------------------------------------------------------- Pipelines

const NEEDS = [
  { value: 'amount', label: 'Amount' },
  { value: 'closeDate', label: 'Close date' },
  { value: 'contactId', label: 'Contact' },
  { value: 'companyId', label: 'Company' },
  { value: 'ownerId', label: 'Owner' },
];

/** Which details a deal must have before it goes into each stage of a pipeline. */
function StageNeeds({
  pipeline,
  rules,
  done,
}: {
  pipeline: Pipeline;
  rules: Record<string, string[]>;
  done: () => void;
}) {
  const fields = useLoad<{ key: string; label: string }[]>('customFields', { objectType: 'deal' });
  const [draft, setDraft] = useState(rules);
  const stuck = useLoad<Record<string, number>>('stuckDays');
  const [days, setDays] = useState<Record<string, string> | null>(null);
  const shownDays =
    days ?? Object.fromEntries(Object.entries(stuck.data ?? {}).map(([k, v]) => [k, String(v)]));
  const { busy, error, run } = useAction();
  const options = [
    ...NEEDS,
    ...(fields.data ?? []).map((f) => ({ value: `custom.${f.key}`, label: f.label })),
  ];
  const toggle = (stageId: string, value: string, on: boolean) => {
    const now = draft[stageId] ?? [];
    setDraft({ ...draft, [stageId]: on ? [...now, value] : now.filter((v) => v !== value) });
  };
  return (
    <div>
      <p className="muted">
        A deal can&apos;t go into a stage until these are filled in. After the days set, a deal
        still in the stage shows as stuck and the team is told.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Stage</th>
            {options.map((o) => (
              <th key={o.value}>{o.label}</th>
            ))}
            <th>Stuck after (days)</th>
          </tr>
        </thead>
        <tbody>
          {pipeline.stages
            .filter((st) => st.outcome !== 'lost')
            .map((st) => (
              <tr key={st.id}>
                <td>{st.name}</td>
                {options.map((o) => (
                  <td key={o.value}>
                    <input
                      type="checkbox"
                      aria-label={`${st.name} needs ${o.label}`}
                      checked={(draft[st.id] ?? []).includes(o.value)}
                      onChange={(e) => {
                        toggle(st.id, o.value, e.target.checked);
                      }}
                    />
                  </td>
                ))}
                <td>
                  {st.outcome === 'open' ? (
                    <input
                      type="number"
                      min={1}
                      max={365}
                      aria-label={`${st.name} stuck after days`}
                      value={shownDays[st.id] ?? ''}
                      onChange={(e) => {
                        setDays({ ...shownDays, [st.id]: e.target.value });
                      }}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
      <ErrorNote error={error} />
      <button
        type="button"
        className="primary"
        disabled={busy}
        onClick={() => {
          const limits = Object.fromEntries(
            Object.entries(shownDays)
              .filter(([, v]) => v.trim() !== '')
              .map(([k, v]) => [k, Number(v)]),
          );
          void run(async () => {
            await call('saveStageRules', { rules: draft });
            await call('saveStuckDays', { days: limits });
          }).then((ok) => {
            if (ok) done();
          });
        }}
      >
        Save what stages need
      </button>
    </div>
  );
}

export function Pipelines({ can }: { can: Can }) {
  const list = useLoad<Pipeline[]>('pipelines');
  const rules = useLoad<Record<string, string[]>>('stageRules');
  const [adding, setAdding] = useState(false);
  const [needs, setNeeds] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  return (
    <>
      <Header title="Pipelines">
        <button
          type="button"
          className="primary"
          onClick={() => {
            setAdding(true);
          }}
        >
          New pipeline
        </button>
      </Header>
      <SettingsTabs current="pipelines" can={can} />
      {adding ? (
        <Card title="New pipeline">
          <PipelineForm
            onCancel={() => {
              setAdding(false);
            }}
            onDone={() => {
              setAdding(false);
              list.reload();
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="pipelines" />
      ) : (
        list.data.map((p) => (
          <Card key={p.id} title={p.name}>
            <ol className="stages">
              {p.stages.map((s) => (
                <li key={s.id}>
                  {s.name}{' '}
                  {(rules.data?.[s.id] ?? []).length > 0 ? (
                    <span className="muted">
                      needs{' '}
                      {(rules.data?.[s.id] ?? [])
                        .map(
                          (v) =>
                            NEEDS.find((n) => n.value === v)?.label.toLowerCase() ??
                            v.replace(/^custom\./, ''),
                        )
                        .join(', ')}{' '}
                      ·{' '}
                    </span>
                  ) : null}
                  <span className="muted">
                    {s.outcome === 'open'
                      ? `${String(Math.round(s.probability * 100))}% likely`
                      : s.outcome}
                  </span>
                </li>
              ))}
            </ol>
            <div className="row">
              <a href="#/deals">Open the board</a>
              {can('saveStageRules') ? (
                <button
                  type="button"
                  onClick={() => {
                    setNeeds(needs === p.id ? null : p.id);
                  }}
                >
                  What each stage needs: {p.name}
                </button>
              ) : null}
              {can('saveDealProgressRule') ? (
                <button
                  type="button"
                  onClick={() => {
                    setMoving(moving === p.id ? null : p.id);
                  }}
                >
                  When deals move forward: {p.name}
                </button>
              ) : null}
            </div>
            {moving === p.id ? (
              <ProgressRules
                stages={p.stages}
                done={() => {
                  setMoving(null);
                }}
              />
            ) : null}
            {needs === p.id && rules.data !== null ? (
              <StageNeeds
                pipeline={p}
                rules={rules.data}
                done={() => {
                  setNeeds(null);
                  rules.reload();
                }}
              />
            ) : null}
          </Card>
        ))
      )}
    </>
  );
}

function PipelineForm({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [stages, setStages] = useState('New\nQualified\nProposal');
  const [won, setWon] = useState('Won');
  const [lost, setLost] = useState('Lost');
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        const open = stages
          .split('\n')
          .map((x) => x.trim())
          .filter((x) => x !== '')
          .map((x) => ({ name: x }));
        void run(() =>
          call('createPipeline', {
            pipeline: {
              name: name.trim(),
              stages: [
                ...open,
                { name: won.trim(), outcome: 'won' },
                { name: lost.trim(), outcome: 'lost' },
              ],
            },
          }),
        ).then((ok) => {
          if (ok) onDone();
        });
      }}
    >
      <Field label="Pipeline name">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <div className="wide">
        <Field label="Stages in order, one per line">
          <textarea
            rows={5}
            value={stages}
            onChange={(e) => {
              setStages(e.target.value);
            }}
          />
        </Field>
      </div>
      <Field label="Won stage">
        <input
          required
          value={won}
          onChange={(e) => {
            setWon(e.target.value);
          }}
        />
      </Field>
      <Field label="Lost stage">
        <input
          required
          value={lost}
          onChange={(e) => {
            setLost(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save pipeline
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Lead scoring

interface ScoreRule {
  id: string;
  name: string;
  kind: 'event' | 'fit';
  eventType: string | null;
  points: number;
  withinDays: number | null;
  maxTimes: number;
}

export function Scoring({ can }: { can: Can }) {
  const rules = useLoad<ScoreRule[]>('scoreRules');
  const events = useLoad<string[]>('events');
  const [adding, setAdding] = useState<'event' | 'fit' | null>(null);
  const [points, setPoints] = useState('10');
  const [note, setNote] = useState<string | null>(null);
  const close = () => {
    setAdding(null);
    rules.reload();
  };
  return (
    <>
      <Header title="Lead scoring">
        <button
          type="button"
          onClick={() => {
            setAdding('event');
          }}
        >
          Points for what they do
        </button>
        <button
          type="button"
          onClick={() => {
            setAdding('fit');
          }}
        >
          Points for who they are
        </button>
      </Header>
      <SettingsTabs current="scoring" can={can} />
      <p className="muted">
        Each person gets a score from these rules. The hottest leads show on Home and in Contacts.
      </p>
      {note === null ? null : <p className="good">{note}</p>}
      {adding === 'event' ? (
        <Card title="Points for what they do">
          <SpecForm
            specs={[
              { key: 'name', label: 'Rule name', required: true },
              {
                key: 'eventType',
                label: 'When they',
                type: 'select',
                required: true,
                options: (events.data ?? []).map((e) => ({ value: e, label: e })),
              },
              {
                key: 'points',
                label: 'Points (minus to take away)',
                type: 'number',
                required: true,
              },
              { key: 'withinDays', label: 'Only in the last … days', type: 'number' },
              { key: 'maxTimes', label: 'Count it at most … times', type: 'number' },
            ]}
            initial={{ points: '10', eventType: 'email.clicked' }}
            submit="Save rule"
            onCancel={() => {
              setAdding(null);
            }}
            onSubmit={async (rule) => {
              await call('createScoreRule', { rule });
              close();
            }}
          />
        </Card>
      ) : null}
      {adding === 'fit' ? (
        <Card title="Points for who they are">
          <FilterBuilder
            nameLabel="Rule name"
            submit="Save rule"
            onCancel={() => {
              setAdding(null);
            }}
            onSubmit={async (name, filter) => {
              await call('createScoreRule', { rule: { name, filter, points: Number(points) } });
              close();
            }}
          >
            <Field label="Points (minus to take away)">
              <input
                type="number"
                required
                value={points}
                onChange={(e) => {
                  setPoints(e.target.value);
                }}
              />
            </Field>
          </FilterBuilder>
        </Card>
      ) : null}
      <ErrorNote error={rules.error} />
      {rules.data === null ? (
        <Loading what="rules" />
      ) : rules.data.length === 0 ? (
        <Card title="No rules yet">
          <p>Start with a sensible set (opens, clicks, form entries, bookings) and change it.</p>
          <ActionButton
            label="Add starter rules"
            primary
            run={() => call('addStarterScoreRules')}
            done={rules.reload}
          />
        </Card>
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>Rule</th>
                <th>For</th>
                <th>Points</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rules.data.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td>
                    {r.kind === 'event' ? (
                      <>
                        <code>{r.eventType}</code>
                        {r.maxTimes > 1 ? ` up to ${String(r.maxTimes)} times` : ''}
                        {r.withinDays === null ? '' : ` in ${String(r.withinDays)} days`}
                      </>
                    ) : (
                      'who they are'
                    )}
                  </td>
                  <td>
                    <Badge tone={r.points > 0 ? 'good' : 'bad'}>
                      {r.points > 0 ? '+' : ''}
                      {r.points}
                    </Badge>
                  </td>
                  <td>
                    <ActionButton
                      label={`Delete ${r.name}`}
                      confirm={`Delete the rule "${r.name}"?`}
                      run={() => call('deleteScoreRule', { id: r.id })}
                      done={rules.reload}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ActionButton
            label="Recalculate scores"
            run={() => call('rescore')}
            done={() => {
              setNote('Scores updated.');
            }}
          />
        </>
      )}
    </>
  );
}
