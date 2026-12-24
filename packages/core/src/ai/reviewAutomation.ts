import type { Ctx } from '../crm/context.js';
import { isSamError } from '../errors.js';
import { getTemplate } from '../channels/templates.js';
import type { ActionRegistry } from '../workflows/actions.js';
import {
  durationMinutes,
  successors,
  validateDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
} from '../workflows/definition.js';
import { getErrorAutomation } from '../workflows/errorCatcher.js';
import { getWorkflow } from '../workflows/store.js';
import { assertAiOn } from './aiSwitch.js';
import { asData } from './assistant.js';
import { tidyWriting } from './guard.js';
import type { ChatModel } from './model.js';
import { hidePrivate } from './private.js';
import { askJson, DATA_RULE, saysTooMuch, within } from './visitorTalk.js';

/**
 * "Could this automation be better?", asked while nothing is wrong. Everything found here is
 * worked out by code, from the steps and from what happened to the people who went through; the
 * AI only sums it up in a few words. A change is a proposal: the editor shows it as before and
 * after, and a person puts it in and saves it.
 */
export interface Finding {
  kind:
    | 'never_runs'
    | 'always_same'
    | 'no_error_path'
    | 'no_consent_check'
    | 'mostly_held_back'
    | 'keeps_writing'
    | 'same_way'
    | 'two_waits';
  nodeId: string;
  /** What was found, with the numbers it rests on. */
  text: string;
  /** The whole automation with this one thing changed, or null when a person has to decide. */
  after: WorkflowDefinition | null;
}

export interface AutomationReview {
  /** People who finished this automation since its steps were last changed. */
  runs: number;
  before: WorkflowDefinition;
  findings: Finding[];
}

/** With fewer runs than this, "nobody got here" says nothing. */
const ENOUGH_RUNS = 10;
const SENDS = new Set(['send_email', 'send_sms', 'send_survey']);

type ActionNode = Extract<WorkflowNode, { type: 'action' }>;

/** The automation without one step: whatever led to it goes to `to`. Null when nothing is left. */
function without(
  def: WorkflowDefinition,
  id: string,
  to: string | null,
): WorkflowDefinition | null {
  if (def.entry === id && to === null) return null;
  const go = (next: string | null) => (next === id ? to : next);
  const nodes = def.nodes
    .filter((n) => n.id !== id)
    .map((n): WorkflowNode => {
      switch (n.type) {
        case 'action':
          return {
            ...n,
            next: go(n.next),
            ...(n.onError === undefined ? {} : { onError: go(n.onError) }),
          };
        case 'wait':
        case 'wait_until':
          return { ...n, next: go(n.next) };
        case 'condition':
          return { ...n, yes: go(n.yes), no: go(n.no) };
        case 'wait_for_event':
          return { ...n, happened: go(n.happened), timeout: go(n.timeout) };
        case 'split':
          return { ...n, branches: n.branches.map((b) => ({ ...b, next: go(b.next) })) };
        case 'approval':
          return { ...n, approved: go(n.approved), rejected: go(n.rejected) };
        case 'branch':
          return {
            ...n,
            cases: n.cases.map((c) => ({ ...c, next: go(c.next) })),
            otherwise: go(n.otherwise),
          };
      }
    });
  const groups = def.groups
    ?.map((g) => ({ ...g, steps: g.steps.filter((s) => s !== id) }))
    .filter((g) => g.steps.length > 0);
  return {
    ...def,
    entry: go(def.entry) ?? def.entry,
    nodes,
    ...(groups === undefined ? {} : { groups }),
  };
}

const withNode = (def: WorkflowDefinition, node: WorkflowNode): WorkflowDefinition => ({
  ...def,
  nodes: def.nodes.map((n) => (n.id === node.id ? node : n)),
});

const KINDS: Record<WorkflowNode['type'], string> = {
  action: 'Step',
  wait: 'Wait',
  wait_until: 'Wait until a date',
  condition: 'Yes or no question',
  wait_for_event: 'Wait for something to happen',
  split: 'Split test',
  approval: 'Ask a person',
  branch: 'Choose a path',
};

function freeId(def: WorkflowDefinition): string {
  for (let i = 1; ; i++) {
    const id = `tell_${String(i)}`;
    if (!def.nodes.some((n) => n.id === id)) return id;
  }
}

/** Looks an automation over. Reads only; the same automation gives the same answer. */
export function reviewAutomation(
  ctx: Ctx,
  registry: ActionRegistry,
  workflowId: string,
): AutomationReview {
  const { definition: def, version } = getWorkflow(ctx, workflowId);
  const name = (n: WorkflowNode) =>
    `“${n.label ?? (n.type === 'action' ? registry.get(n.action)?.label : undefined) ?? KINDS[n.type]}”`;
  const findings: Finding[] = [];
  const found = (
    kind: Finding['kind'],
    node: WorkflowNode,
    text: string,
    after: WorkflowDefinition | null = null,
  ) => {
    findings.push({ kind, nodeId: node.id, text, after: after === null ? null : valid(after) });
  };
  /** A change SAM would refuse on saving is not worth showing. */
  const valid = (after: WorkflowDefinition) => {
    try {
      return validateDefinition(ctx, after, registry);
    } catch (error) {
      if (!isSamError(error)) throw error;
      return null;
    }
  };

  const runs = ctx.db
    .prepare(
      "SELECT count(*) FROM enrollments WHERE workflow_id = ? AND version = ? AND status <> 'active'",
    )
    .pluck()
    .get(workflowId, version) as number;
  const log = ctx.db
    .prepare(
      `SELECT s.node_id AS node, s.outcome, json_extract(s.detail, '$.branch') AS branch,
         json_extract(s.detail, '$.status') AS status, count(DISTINCT e.id) AS people
       FROM enrollment_steps s JOIN enrollments e ON e.id = s.enrollment_id
       WHERE e.workflow_id = ? AND e.version = ? AND s.node_id IS NOT NULL
       GROUP BY 1, 2, 3, 4`,
    )
    .all(workflowId, version) as {
    node: string;
    outcome: string;
    branch: number | null;
    status: string | null;
    people: number;
  }[];
  const at = (id: string) => log.filter((l) => l.node === id);
  const before = (id: string) => def.nodes.filter((n) => successors(n).includes(id));

  for (const n of def.nodes) {
    const seen = at(n.id);
    if (runs >= ENOUGH_RUNS && seen.length === 0) {
      // Only the first step of a part nobody reaches: the rest follows from it.
      const from = before(n.id).find((b) => at(b.id).length > 0);
      if (from !== undefined) {
        found(
          'never_runs',
          n,
          `${String(runs)} people finished, and nobody ever reached ${name(n)}, which comes after ${name(from)}. Check that what leads there is what you meant.`,
        );
      }
    }
    if (n.type === 'condition' && n.yes !== n.no) {
      const count = (o: string) => seen.find((l) => l.outcome === o)?.people ?? 0;
      const [yes, no] = [count('yes'), count('no')];
      if (yes + no >= ENOUGH_RUNS && (yes === 0 || no === 0)) {
        found(
          'always_same',
          n,
          `${name(n)} had the answer ${yes === 0 ? 'no' : 'yes'} for all ${String(yes + no)} people. If that will not change, you can do without the question.`,
        );
      }
    }
    const ways = new Set(successors(n));
    if ((n.type === 'condition' || n.type === 'branch' || n.type === 'split') && ways.size === 1) {
      const to = [...ways][0] ?? null;
      found(
        'same_way',
        n,
        `Every answer to ${name(n)} leads to the same place, so it makes no difference and can go.`,
        without(def, n.id, to),
      );
    }
    if (n.type === 'wait') {
      const next = def.nodes.find((x) => x.id === n.next);
      if (next?.type === 'wait' && before(next.id).length === 1) {
        const total = durationMinutes(n.duration) + durationMinutes(next.duration);
        const after = without(
          withNode(def, {
            ...n,
            duration: {
              days: Math.floor(total / 1440),
              hours: Math.floor((total % 1440) / 60),
              minutes: total % 60,
            },
          }),
          next.id,
          next.next,
        );
        found(
          'two_waits',
          n,
          'Two waits come right after each other. One wait does the same.',
          after,
        );
      }
    }
    if (n.type === 'action') lookAtAction(n, seen);
  }

  function lookAtAction(n: ActionNode, seen: typeof log): void {
    const params = n.params ?? {};
    if (
      n.onError === undefined &&
      getErrorAutomation(ctx) === null &&
      reachesOut(registry, n.action)
    ) {
      const id = freeId(def);
      const tell: WorkflowNode = {
        id,
        type: 'action',
        action: 'notify_team',
        params: {
          message: `“${(n.label ?? registry.get(n.action)?.label ?? 'A step').slice(0, 80)}” did not work for {{fullName}}: {{steps.${n.id}.error}}`,
        },
        next: n.next,
        ...(n.ui === undefined ? {} : { ui: { x: n.ui.x + 260, y: n.ui.y + 75 } }),
      };
      found(
        'no_error_path',
        n,
        `${name(n)} needs something outside SAM. If that does not answer, the run ends there and nobody is told. It could tell your team and carry on.`,
        { ...def, nodes: [...withNode(def, { ...n, onError: id }).nodes, tell] },
      );
    }
    if (!SENDS.has(n.action)) return;
    if (n.action === 'send_sms' && params.kind === 'transactional') {
      found(
        'no_consent_check',
        n,
        `${name(n)} is set as a service text, so it also goes to people who never agreed to texts from you. That is only right for news about something they ordered or booked. For anything else, make it a marketing text: then only people who agreed get it.`,
        withNode(def, { ...n, params: { ...params, kind: 'marketing' } }),
      );
    }
    if (n.action === 'send_email' && typeof params.templateId === 'string') {
      let kind = null;
      try {
        kind = getTemplate(ctx, params.templateId).kind;
      } catch (error) {
        if (!isSamError(error)) throw error; // Deleted since: saving says so.
      }
      if (kind === 'transactional') {
        found(
          'no_consent_check',
          n,
          `The email of ${name(n)} is a service email, so it also goes to people who never agreed to marketing. If it advertises anything, open the email in Marketing and make it a marketing email.`,
        );
      }
    }
    const people = (statuses: string[]) =>
      seen
        .filter((l) => l.outcome === 'done' && statuses.includes(l.status ?? ''))
        .reduce((sum, l) => sum + l.people, 0);
    const [held, sent] = [people(['suppressed']), people(['sent'])];
    if (held + sent >= ENOUGH_RUNS && held > sent) {
      found(
        'mostly_held_back',
        n,
        `${name(n)} was held back for ${String(held)} of ${String(held + sent)} people, because they had not agreed, or have no address or number. Ask for their OK first, or start this automation only for people who gave it.`,
      );
    }
  }

  const writes = def.nodes.filter((n) => n.type === 'action' && SENDS.has(n.action));
  const [, second] = writes;
  if (second !== undefined && def.exitOn === undefined && def.exitWhen === undefined) {
    found(
      'keeps_writing',
      second,
      `It can send ${String(writes.length)} messages, and goes on even after someone answers. It could stop for a person as soon as they reply.`,
      { ...def, exitOn: ['email.replied', 'sms.received', 'whatsapp.received'] },
    );
  }
  return { runs, before: def, findings };
}

/** Whether a step can fail because of something outside SAM. */
const reachesOut = (registry: ActionRegistry, action: string): boolean =>
  !SENDS.has(action) &&
  (action === 'web_request' ||
    action === 'read_web_page' ||
    action.startsWith('ai_') ||
    registry.get(action)?.needs !== undefined);

/** What the AI makes of the findings, in a few sentences; null when it has nothing sound to say. */
export async function sumUpReview(
  ctx: Ctx,
  model: ChatModel,
  registry: ActionRegistry,
  workflowId: string,
  limitMs = 90_000,
): Promise<string | null> {
  assertAiOn(ctx);
  const { findings } = reviewAutomation(ctx, registry, workflowId);
  if (findings.length === 0) return null;
  const facts = findings.map((f) => hidePrivate(ctx, f.text));
  const r = await within(limitMs, (signal) =>
    askJson(
      model,
      [
        {
          role: 'system',
          content: `Someone who is not technical asks how to make an automation better. ${DATA_RULE} Say in at most three short, friendly sentences what matters most of these findings and what to look at first. Add no facts, numbers or advice of your own.`,
        },
        { role: 'user', content: asData(facts) },
      ],
      { summary: { type: 'string' } },
      signal,
    ),
  );
  const summary = typeof r.summary === 'string' ? tidyWriting(r.summary, { plain: true }) : '';
  return summary === '' || summary.length > 600 || saysTooMuch(summary, facts, '') !== null
    ? null
    : summary;
}
