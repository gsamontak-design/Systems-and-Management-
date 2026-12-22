import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { ask, DATA_RULE, parseJson, wrap } from '../workflows/aiSteps.js';
import { validateDefinition, type WorkflowDefinition } from '../workflows/definition.js';
import { enrollmentSteps, getEnrollment } from '../workflows/engine.js';
import { nameList, plainParams } from '../workflows/share.js';
import { getWorkflow } from '../workflows/store.js';
import { assertAiOn } from './aiSwitch.js';
import { businessFacts, checkWriting } from './guard.js';
import type { ChatModel } from './model.js';
import { hidePrivate } from './private.js';

/**
 * "Fix my automation": the local AI reads why a step failed, explains it and may propose
 * other settings for that one step. It only ever proposes: the answer is checked like
 * anything a person types, shown as before and after, and nothing is saved or switched on
 * until a person does it. The error can hold text from outside (another app's answer), so it
 * is data, and a link, address, amount or code that wasn't in the step already is refused.
 */
export interface FixProposal {
  nodeId: string;
  explanation: string;
  /** The step's settings as proposed, or null when no safe change was found. */
  params: Record<string, unknown> | null;
  before: WorkflowDefinition;
  after: WorkflowDefinition | null;
}

const RISKY = new Set(['link', 'email', 'phone', 'money', 'code']);

export async function proposeFix(
  ctx: Ctx,
  model: ChatModel,
  registry: ActionRegistry,
  enrollmentId: string,
): Promise<FixProposal> {
  assertAiOn(ctx);
  const run = getEnrollment(ctx, enrollmentId);
  const failed = enrollmentSteps(ctx, run.id).findLast((s) => s.outcome === 'failed');
  const before = getWorkflow(ctx, run.workflowId).definition;
  const node = before.nodes.find((n) => n.id === failed?.nodeId);
  const reason = failed?.detail.error ?? failed?.detail.reason;
  if (run.status !== 'failed' || failed === undefined || node === undefined) {
    throw new SamError('CONFLICT', 'This run has no failed step that is still in the automation');
  }
  const action = node.type === 'action' ? registry.get(node.action) : undefined;
  if (node.type !== 'action' || action === undefined) {
    throw new SamError('CONFLICT', 'Only a step that does something can be fixed this way');
  }
  const params = node.params ?? {};
  // Keys typed into the step are never shown to the AI, and it can't change those settings.
  const shown = plainParams(node.action, params, () => undefined);
  const told = (value: unknown) => hidePrivate(ctx, JSON.stringify(value));

  const raw = await ask(
    model,
    `A step in an automation failed. Say why in one or two short, friendly sentences for someone who is not technical, then change its settings only if that would solve it.
Answer with JSON {"explanation": text, "change": boolean, "settings": object with only the settings to change}.
Use only settings from the list below. Never add links, email addresses, phone numbers, prices or codes. If the cause is outside the step (a connection, a missing record, a password), set "change" to false and say what the person should do.
${DATA_RULE}`,
    [
      `The step: ${action.label}. ${action.description}`,
      `Its settings can be: ${JSON.stringify(z.toJSONSchema(action.params, { unrepresentable: 'any' })).slice(0, 3000)}`,
      `Its settings now: ${told(shown)}`,
      `What there is to choose from: ${JSON.stringify(nameList(ctx)).slice(0, 2500)}`,
      `The error:\n${wrap(hidePrivate(ctx, typeof reason === 'string' ? reason : 'unknown'))}`,
    ].join('\n\n'),
    {
      type: 'object',
      properties: {
        explanation: { type: 'string' },
        change: { type: 'boolean' },
        settings: { type: 'object' },
      },
      required: ['explanation', 'change', 'settings'],
    },
  );
  const said = parseJson(raw);
  const trusted = [JSON.stringify(params), businessFacts(ctx)];
  const risky = (text: string, context: string[] = []) =>
    checkWriting(text, { trusted, context }).some((p) => RISKY.has(p.kind));
  const words = typeof said.explanation === 'string' ? said.explanation.trim().slice(0, 600) : '';
  const explanation =
    words === '' || risky(words)
      ? 'The AI could not explain this one. The error is shown next to the step.'
      : words;
  const none: FixProposal = { nodeId: node.id, explanation, params: null, before, after: null };

  if (said.change !== true || typeof said.settings !== 'object' || said.settings === null) {
    return none;
  }
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const changes = Object.entries(said.settings).filter(
    ([key, value]) =>
      !same(value, shown[key]) && !same(value, JSON.parse(told(shown[key] ?? null))),
  );
  if (
    changes.length === 0 ||
    changes.some(([key]) => !same(shown[key], params[key])) ||
    risky(JSON.stringify(Object.fromEntries(changes)))
  ) {
    return none;
  }
  const next = { ...params, ...Object.fromEntries(changes) };
  try {
    const after = validateDefinition(
      ctx,
      {
        ...before,
        nodes: before.nodes.map((n) => (n.id === node.id ? { ...n, params: next } : n)),
      },
      registry,
    );
    return { ...none, params: next, after };
  } catch {
    // Settings that SAM would refuse on saving are not worth showing.
    return none;
  }
}
