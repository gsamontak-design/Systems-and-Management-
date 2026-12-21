import { z } from 'zod';
import { timestamp } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { fillFields } from '../channels/templates.js';
import type { ActionContext, ActionRegistry } from './actions.js';
import { logStep } from './engine.js';
import { fillDeep, flattenValues, stepValues } from './values.js';

/**
 * The "Repeat for each item" step: runs one other action once for every item of a list, for
 * the same contact. Finished items are written down (step_items), so a retry or a wait for
 * the hourly sending limit carries on where it stopped and never does an item twice.
 */
export const MAX_ITEMS = 100;
const NAME = 'for_each';

/**
 * Actions that use (part of) their settings exactly as written, so {{item}} has to be put in
 * for them. The others fill their own tags, and must: they know what is safe for a web
 * address or an AI's instructions.
 */
const TAKES_TEXT_AS_IS = new Set([
  'update_contact',
  'create_deal',
  'record_event',
  'assign_owner',
  'start_automation',
  'stop_automations',
  'move_deal',
  'send_email',
  'send_sms',
  'send_survey',
]);

/**
 * Fills the tags in the settings of an action that would use them as written. Values are only
 * ever text: tags written inside one are never filled in later.
 */
export function fillAsIs(params: unknown, values: Record<string, string>): unknown {
  const plain = Object.entries(values).map(([k, v]) => [k, v.replaceAll('{{', '{ {')]);
  return fillDeep(params, Object.fromEntries(plain) as Record<string, string>);
}

/** Whether a step's own settings are filled before it runs. */
export function filledFirst(action: string): boolean {
  // An email's subject lines stay as written, so an A/B test can compare them; the email
  // fills its own personal fields.
  return TAKES_TEXT_AS_IS.has(action) && action !== 'send_email';
}

/** The names of the actions a step uses: its own, and the one it repeats. */
export function usedActions(action: string, params: unknown): string[] {
  const inner =
    action === NAME ? (params as { action?: unknown } | null | undefined)?.action : undefined;
  return typeof inner === 'string' ? [action, inner] : [action];
}

/** A list as people or earlier steps give it: a JSON list, or one item per line, or commas. */
export function splitItems(text: string): string[] {
  let items: unknown[] | null = null;
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data === 'object' && data !== null) items = Array.isArray(data) ? data : [data];
  } catch {
    // Not JSON: plain text.
  }
  return (items ?? text.split(text.trim().includes('\n') ? /\r?\n/ : ','))
    .map((i) => (typeof i === 'string' ? i : i === null ? '' : JSON.stringify(i)).trim())
    .filter((i) => i !== '');
}

/** {{item}}, {{itemNumber}} and, for a list of records, {{item.name}} and so on. */
function itemValues(item: string, number: number): Record<string, string> {
  let data: unknown = null;
  try {
    data = JSON.parse(item);
  } catch {
    // Plain text: only {{item}} itself.
  }
  return {
    ...(typeof data === 'object' ? flattenValues(data, 'item') : {}),
    item,
    itemNumber: String(number),
  };
}

/**
 * The items this step is working through. They are kept in the run's log on the first go, so
 * a list that changes before a retry can't make it skip or repeat the wrong ones.
 */
function keptItems(
  ac: ActionContext,
  nodeId: string,
  read: () => string[],
): { items: string[]; leftOut: number } {
  const row = ac.ctx.db
    .prepare(
      "SELECT detail FROM enrollment_steps WHERE enrollment_id = ? AND node_id = ? AND outcome = 'repeating'",
    )
    .get(ac.enrollmentId, nodeId) as { detail: string } | undefined;
  if (row !== undefined) return JSON.parse(row.detail) as { items: string[]; leftOut: number };
  const all = read();
  const list = { items: all.slice(0, MAX_ITEMS), leftOut: Math.max(0, all.length - MAX_ITEMS) };
  logStep(ac.ctx, ac.enrollmentId, nodeId, 'repeating', list);
  return list;
}

export function registerForEach(registry: ActionRegistry): ActionRegistry {
  return registry.register({
    name: NAME,
    label: 'Repeat for each item',
    description:
      "Do one action once for every item in a list, e.g. a task for each product in {{trigger.products}}. The list is one item per line or separated by commas (100 at most). The action's settings can use {{item}} and {{itemNumber}}, and {{item.name}} when the items are records.",
    params: z
      .object({
        list: z.string().trim().min(1).max(20_000),
        action: z.string().min(1),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .superRefine((p, check) => {
        const problem = (message: string, path: string[]) => {
          check.addIssue({ code: 'custom', message, path });
        };
        if (p.action === NAME) {
          problem('a repeat cannot be put inside another repeat', ['action']);
          return;
        }
        const inner = registry.get(p.action);
        if (inner === undefined) {
          problem(`there is no action called "${p.action}"`, ['action']);
          return;
        }
        const parsed = inner.params.safeParse(p.params ?? {});
        for (const i of parsed.error?.issues ?? []) {
          problem(i.message, ['params', ...i.path.map(String)]);
        }
      }),
    check: (ctx, p) => registry.get(p.action)?.check?.(ctx, p.params ?? {}) ?? null,
    run: async (ac, p) => {
      const { ctx, enrollmentId, stepKey } = ac;
      const inner = registry.get(p.action);
      /* v8 ignore next -- the settings were checked just before this ran */
      if (inner === undefined) throw new Error(`There is no action called "${p.action}"`);
      const nodeId = stepKey.slice(enrollmentId.length + 1);
      const values = stepValues(ac);
      const { items, leftOut } = keptItems(ac, nodeId, () =>
        splitItems(fillFields(p.list, values)),
      );
      const done = new Set(
        ctx.db
          .prepare('SELECT item_index FROM step_items WHERE enrollment_id = ? AND node_id = ?')
          .pluck()
          .all(enrollmentId, nodeId) as number[],
      );
      // shortcut: items run one after another in one go; hand over between items if slow lists hold up other automations.
      for (const [index, item] of items.entries()) {
        if (done.has(index)) continue;
        const withItem = { ...values, ...itemValues(item, index + 1) };
        let params: unknown = p.params ?? {};
        if (TAKES_TEXT_AS_IS.has(p.action)) {
          params = fillAsIs(params, withItem);
        }
        await inner.run(
          { ...ac, stepKey: `${stepKey}:${String(index)}`, values: withItem },
          parseInput(inner.params, params, `settings for item ${String(index + 1)}`),
        );
        ctx.db
          .prepare(
            'INSERT INTO step_items (enrollment_id, node_id, item_index, done_at) VALUES (?, ?, ?, ?)',
          )
          .run(enrollmentId, nodeId, index, timestamp(ctx));
      }
      return { ran: items.length, ...(leftOut === 0 ? {} : { leftOut }) };
    },
  });
}
