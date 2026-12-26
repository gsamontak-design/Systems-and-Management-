import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { AiTool } from './tools.js';

/**
 * What the AI may do with each of its tools: ask a person first, do it straight away, or
 * never. The rule here is the most any AI may do; an agent or an automation step can only be
 * stricter. AI apps outside SAM always ask, whatever the rule says, and so does the chat, but
 * for one thing: a connected app's tool that only looks things up and is on "allow".
 */
export const TOOL_RULES = ['ask', 'allow', 'never'] as const;
export type ToolRule = (typeof TOOL_RULES)[number];

/** Every change SAM's own tools can make, in plain words. */
const CHANGES: Record<string, string> = {
  create_task: 'Add tasks',
  complete_task: 'Tick off tasks',
  add_note: 'Write notes on contacts',
  update_contact: 'Change contact details',
  create_contact: 'Add contacts',
  create_deal: 'Open deals',
  create_ticket: 'Open support tickets',
  create_record: 'Add your own kinds of record',
  create_list: 'Make lists of people',
  log_call: 'Log calls and meetings',
  draft_email: 'Draft emails',
  draft_social_post: 'Draft social posts',
  draft_workflow: 'Draft automations',
  create_product: 'Add products and prices',
  create_quote: 'Draft quotes',
  create_invoice: 'Draft invoices',
};
/** Money, or something that sends once a person switches it on: never without asking. */
const CAREFUL = new Set(['create_product', 'create_quote', 'create_invoice', 'draft_workflow']);

/** The changes a named agent can be given (logging a call says a person made it). */
export const AGENT_CHANGES = Object.keys(CHANGES).filter(
  (t) => t !== 'log_call' && t !== 'draft_workflow',
);

/** Words of a tool that sends, deletes or moves money, in another app. */
const RISKY =
  /\b(send|sends|sending|reply|replies|publish|post|posts|delete|deletes|remove|removes|erase|cancel|pay|pays|payment|payments|refund|refunds|charge|charges|transfer|purchase|buy|withdraw)\b/i;

export const appKey = (appId: string, tool: string) => `app:${appId}:${tool}`;

/** The app and tool a rule or a waiting change is about, or null for SAM's own tools. */
export function readAppKey(key: string): { appId: string; tool: string } | null {
  const m = /^app:([^:]+):(.+)$/s.exec(key);
  return m?.[1] === undefined || m[2] === undefined ? null : { appId: m[1], tool: m[2] };
}

interface AppToolRow {
  name: string;
  description: string;
  only_reads: number;
  app: string;
}

function appTool(ctx: Ctx, key: string): AppToolRow | undefined {
  const k = readAppKey(key);
  if (k === null) return undefined;
  return ctx.db
    .prepare(
      `SELECT t.name, t.description, t.only_reads, a.name AS app FROM connected_app_tools t
       JOIN connected_apps a ON a.id = t.app_id WHERE t.app_id = ? AND t.name = ?`,
    )
    .get(k.appId, k.tool) as AppToolRow | undefined;
}

/**
 * Another app's tool can only go ahead without asking when that app says it just reads, and
 * nothing in its name or description sounds like sending, deleting or paying.
 */
export function onlyReads(tool: { name: string; description: string; reads: boolean }): boolean {
  const name = tool.name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}]+/gu, ' ');
  return tool.reads && !RISKY.test(`${name} ${tool.description}`);
}

/** Whether a tool may ever run without a person saying yes. */
export function mayAllow(ctx: Ctx, key: string): boolean {
  if (key in CHANGES) return !CAREFUL.has(key);
  const t = appTool(ctx, key);
  return (
    t !== undefined &&
    onlyReads({ name: t.name, description: t.description, reads: t.only_reads === 1 })
  );
}

/** A tool in plain words, e.g. "Add tasks" or "list orders (My Shop)". */
export function toolLabel(ctx: Ctx, key: string): string {
  const own = CHANGES[key];
  if (own !== undefined) return own;
  const t = appTool(ctx, key);
  return t === undefined ? 'A tool that is gone' : `${t.name.replaceAll('_', ' ')} (${t.app})`;
}

/** The rule for a tool. SAM's own are allowed until changed; another app's always ask first. */
export function toolRule(ctx: Ctx, key: string): ToolRule {
  const row = ctx.db.prepare('SELECT rule FROM ai_tool_rules WHERE tool = ?').get(key) as
    { rule: ToolRule } | undefined;
  const rule = row?.rule ?? (readAppKey(key) === null ? 'allow' : 'ask');
  return rule === 'allow' && !mayAllow(ctx, key) ? 'ask' : rule;
}

/** The stricter of two rules. */
export const stricter = (a: ToolRule, b: ToolRule): ToolRule =>
  a === 'never' || b === 'never' ? 'never' : a === 'ask' || b === 'ask' ? 'ask' : 'allow';

/** Refuses a change the owner never lets an AI make, whichever AI asks. */
export function assertToolOn(ctx: Ctx, key: string): void {
  if (toolRule(ctx, key) === 'never') {
    throw new SamError(
      'FORBIDDEN',
      `“${toolLabel(ctx, key)}” is set to “Never” for the AI (Automations > What the AI may do)`,
    );
  }
}

/** The tools without the changes set to "Never". */
export function toolsOn(ctx: Ctx, tools: Map<string, AiTool>): Map<string, AiTool> {
  return new Map(
    [...tools].filter(([name, t]) => t.kind === 'read' || toolRule(ctx, name) !== 'never'),
  );
}

export interface ToolRuleView {
  key: string;
  label: string;
  rule: ToolRule;
  /** False when it sends, deletes or touches money: then only "ask" or "never". */
  mayAllow: boolean;
  /** Whether a named agent can be given it. */
  forAgents: boolean;
  /** The connected app it belongs to, or null for SAM's own. */
  app: string | null;
  /** What the other app says the tool does (its own words). */
  description: string | null;
}

/** Every tool that changes something or belongs to another app, with its rule. */
export function listToolRules(ctx: Ctx): ToolRuleView[] {
  const apps = ctx.db
    .prepare(
      `SELECT t.app_id AS appId, t.name, t.description, a.name AS app FROM connected_app_tools t
       JOIN connected_apps a ON a.id = t.app_id ORDER BY a.name, t.name`,
    )
    .all() as { appId: string; name: string; description: string; app: string }[];
  const view = (key: string) => ({
    key,
    rule: toolRule(ctx, key),
    mayAllow: mayAllow(ctx, key),
  });
  return [
    ...Object.entries(CHANGES).map(([key, label]) => ({
      ...view(key),
      label,
      forAgents: AGENT_CHANGES.includes(key),
      app: null,
      description: null,
    })),
    ...apps.map((t) => ({
      ...view(appKey(t.appId, t.name)),
      label: t.name.replaceAll('_', ' '),
      forAgents: true,
      app: t.app,
      description: t.description,
    })),
  ];
}

export function setToolRule(ctx: Ctx, key: string, rule: unknown): ToolRuleView[] {
  const v = parseInput(z.enum(TOOL_RULES), rule, 'rule');
  if (!(key in CHANGES) && appTool(ctx, key) === undefined) throw notFound('Tool', key);
  if (v === 'allow' && !mayAllow(ctx, key)) {
    throw new SamError(
      'VALIDATION',
      `“${toolLabel(ctx, key)}” can send, delete or touch money, so it always asks first. Choose “Always ask” or “Never”.`,
    );
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO ai_tool_rules (tool, rule, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(tool) DO UPDATE SET rule = excluded.rule, updated_at = excluded.updated_at`,
      )
      .run(key, v, timestamp(ctx));
    audit(ctx, {
      action: 'ai_tool.rule_changed',
      summary: `“${toolLabel(ctx, key)}” by the AI: ${v === 'ask' ? 'always ask' : v}`,
    });
  })();
  return listToolRules(ctx);
}
