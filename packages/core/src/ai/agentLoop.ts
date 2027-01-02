import { asSeenBy } from '../security/sealed.js';
import { EVERYTHING, seenByNow } from '../team/access.js';
import type { Ctx } from '../crm/context.js';
import { isSamError, SamError } from '../errors.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { assertAiOn } from './aiSwitch.js';
import { asData, copiedFromData } from './assistant.js';
import { stripThinking, type AiMessage, type ChatModel, type ToolSpec } from './model.js';
import { queueChange } from './pending.js';
import type { ToolRule } from './toolRules.js';
import {
  checkToolArgs,
  contactNamedIn,
  findOpenTask,
  resolveContact,
  toolSpecs,
  type AiTool,
  type PreparedWrite,
} from './tools.js';

/**
 * The rounds of an AI agent: ask the model, run the tools it picks, tell it what came back,
 * until it is done or a limit is reached. Used by the automation step and by named agents,
 * so the safety rules are the same: data is marked as data, a change copied from data is
 * refused, and the limits hold whatever the model says.
 */
export interface AgentLimits {
  /** How many times the AI may think and use tools. */
  rounds: number;
  /** How many changes it may make or ask for. */
  changes: number;
  /** How many different contacts it may change. */
  records: number;
}

/** What a run has used. An agent given work by another also uses up the other's limits. */
export class Budget {
  private rounds = 0;
  private changes = 0;
  private readonly contacts = new Set<string>();

  constructor(
    private readonly limits: AgentLimits,
    private readonly parent: Budget | null = null,
  ) {}

  private chain(): Budget[] {
    return [this, ...(this.parent?.chain() ?? [])];
  }

  /** Uses one round; false when there are none left. */
  takeRound(): boolean {
    const all = this.chain();
    if (all.some((b) => b.rounds >= b.limits.rounds)) return false;
    for (const b of all) b.rounds += 1;
    return true;
  }

  /** Why one more change may not be made, or null. */
  changeProblem(contactId: string | null): string | null {
    for (const b of this.chain()) {
      if (b.changes >= b.limits.changes) {
        return `At most ${String(b.limits.changes)} changes per run`;
      }
      if (contactId !== null && !b.contacts.has(contactId) && b.contacts.size >= b.limits.records) {
        return b.limits.records === 1
          ? 'This run may change one contact only; it cannot change other contacts.'
          : `This run may change at most ${String(b.limits.records)} contacts`;
      }
    }
    return null;
  }

  spend(contactId: string | null): void {
    for (const b of this.chain()) {
      b.changes += 1;
      if (contactId !== null) b.contacts.add(contactId);
    }
  }

  /** Counts a contact as already being worked on (the one an automation runs for). */
  about(contactId: string): void {
    for (const b of this.chain()) b.contacts.add(contactId);
  }
}

/** Everything read so far, shared with the agents work is handed to. */
export interface Seen {
  /** Lower-case text from records, customers and other apps. */
  data: string[];
  /** Where it came from: "records", or a connected app's id. */
  sources: Set<string>;
}

export type StepKind = 'looked' | 'changed' | 'asked' | 'refused' | 'handed' | 'app';

/** One thing an agent did, in plain words. */
export interface LoopStep {
  kind: StepKind;
  text: string;
  /** The waiting change it asked for. */
  changeId?: string;
}

/** A tool that isn't one of SAM's own: another app, another agent, the agent's notes. */
export interface ExtraTool {
  spec: ToolSpec;
  run: (args: unknown) => string | Promise<string>;
}

export interface LoopOptions {
  /** Changes made through this ctx are recorded as the AI's (`ctx.ai`). */
  ctx: Ctx;
  registry: ActionRegistry;
  model: ChatModel;
  messages: AiMessage[];
  /** What the owner wrote: words from here may be used in a change. */
  trusted: string;
  seen: Seen;
  budget: Budget;
  /** SAM's own tools the AI may use. */
  tools: AiTool[];
  extras?: Map<string, ExtraTool>;
  /** The rule for one of SAM's changes. */
  rule: (tool: string) => ToolRule;
  /** Shown next to changes that wait for a person. */
  requestedBy: string;
  /** Said when it asks for a tool it doesn't have. */
  notAllowed: (tool: string) => string;
  /** Another reason it may not change this contact, or null. */
  contactProblem?: (contactId: string) => string | null;
  /** Called when a round starts: throws or returns false to stop there. */
  mayGoOn?: () => boolean;
  signal?: AbortSignal;
  onStep?: (step: LoopStep) => void;
}

export interface LoopResult {
  /** The AI's closing words, or null when it ran out of rounds or time. */
  answer: string | null;
  did: string[];
}

/** The contact a change is about, or null. A new contact counts as one too. */
function contactOf(ctx: Ctx, tool: AiTool, args: Record<string, unknown>): string | null {
  if (typeof args.contact === 'string') return resolveContact(ctx, args.contact).id;
  if (tool.name === 'create_contact') return `new:${JSON.stringify(args).toLowerCase()}`;
  // A to-do that names someone is put on their page, so it counts as changing them.
  if (tool.name === 'create_task') return contactNamedIn(ctx, String(args.title))?.id ?? null;
  if (tool.name === 'complete_task') {
    const task = findOpenTask(ctx, String(args.task));
    return ctx.db.prepare('SELECT contact_id FROM tasks WHERE id = ?').pluck().get(task.id) as
      string | null;
  }
  return null;
}

/** A change this AI already asked for that nobody has answered yet. */
export function alreadyWaiting(ctx: Ctx, by: string, tool: string, args: unknown): boolean {
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM pending_changes
         WHERE status = 'waiting' AND requested_by = ? AND tool = ? AND args = ?`,
      )
      .get(by.slice(0, 100), tool, JSON.stringify(args)) !== undefined
  );
}

const KEEP_WHOLE = 6;
const SHORTENED = 600;

/** The conversation with old answers shortened, so a long run still fits a small model. */
function fitting(messages: readonly AiMessage[]): AiMessage[] {
  const answers = messages.filter((m) => m.role === 'tool');
  const old = new Set(answers.slice(0, -KEEP_WHOLE));
  return messages.map((m) =>
    old.has(m) && m.content.length > SHORTENED
      ? {
          ...m,
          content: `${m.content.slice(0, SHORTENED)}…(cut)${m.content.startsWith('<data>') ? '</data>' : ''}`,
        }
      : m,
  );
}

const WAITING = 'Waiting for a person to say yes';

export async function runLoop(o: LoopOptions): Promise<LoopResult> {
  const { ctx, budget, seen, messages } = o;
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const extras = o.extras ?? new Map<string, ExtraTool>();
  const specs = [...toolSpecs(o.tools), ...[...extras.values()].map((e) => e.spec)];
  const did: string[] = [];
  const note = (step: LoopStep) => o.onStep?.(step);

  const use = async (name: string, given: unknown): Promise<string> => {
    const extra = extras.get(name);
    if (extra !== undefined) return extra.run(given);
    const tool = byName.get(name);
    if (tool === undefined) throw new SamError('VALIDATION', o.notAllowed(name));
    const args = checkToolArgs(tool, given) as Record<string, unknown>;
    if (tool.kind === 'read') {
      const result = seenByNow(ctx, asSeenBy(ctx, EVERYTHING, 'ai'), (c) => tool.run(c, args));
      seen.data.push(JSON.stringify(result).toLowerCase());
      seen.sources.add('records');
      note({ kind: 'looked', text: name });
      return asData(result);
    }
    const contactId = contactOf(ctx, tool, args);
    const other = contactId === null ? null : (o.contactProblem?.(contactId) ?? null);
    if (other !== null) throw new SamError('VALIDATION', other);
    const copied = copiedFromData(args, o.trusted, seen.data);
    if (copied !== null) {
      throw new SamError(
        'VALIDATION',
        `"${copied}" comes from customer data, not from the goal; describe the change in your own words.`,
      );
    }
    const problem = budget.changeProblem(contactId);
    if (problem !== null) throw new SamError('VALIDATION', problem);
    const rule = o.rule(name);
    if (rule === 'never') throw new SamError('VALIDATION', o.notAllowed(name));
    if (rule === 'ask') {
      if (alreadyWaiting(ctx, o.requestedBy, name, args)) {
        return `${WAITING} already. Do not ask again.`;
      }
      const change = queueChange(ctx, o.registry, { tool: name, args, requestedBy: o.requestedBy });
      budget.spend(contactId);
      did.push(`Asked to: ${change.summary}`);
      note({ kind: 'asked', text: change.summary, changeId: change.id });
      return `${WAITING}: ${change.summary}. Do not ask again; carry on with the rest.`;
    }
    const prepared = tool.run(ctx, args) as PreparedWrite;
    assertAiOn(ctx);
    const made = ctx.db.transaction(() => prepared.apply(ctx))();
    budget.spend(name === 'create_contact' ? String(made) : contactId);
    did.push(prepared.summary);
    note({ kind: 'changed', text: prepared.summary });
    return `Done: ${prepared.summary}`;
  };

  while (o.mayGoOn?.() !== false && budget.takeRound()) {
    assertAiOn(ctx);
    const reply = await o.model.chat(fitting(messages), {
      tools: specs,
      ...(o.signal === undefined ? {} : { signal: o.signal }),
    });
    if (reply.toolCalls.length === 0) {
      return { answer: stripThinking(reply.content).trim() || 'Done.', did };
    }
    messages.push({ role: 'assistant', content: reply.content, toolCalls: reply.toolCalls });
    for (const call of reply.toolCalls.slice(0, 6)) {
      let answer: string;
      try {
        answer = await use(call.name, call.arguments);
      } catch (error) {
        if (!isSamError(error)) throw error;
        answer = `Error: ${error.message}`;
        note({ kind: 'refused', text: error.message });
      }
      messages.push({ role: 'tool', content: answer, toolCallId: call.id, toolName: call.name });
    }
  }
  return { answer: null, did };
}
