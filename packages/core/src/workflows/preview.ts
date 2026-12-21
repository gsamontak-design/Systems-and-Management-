import type { Ctx } from '../crm/context.js';
import { compileFilter } from '../crm/filters.js';
import { getContact } from '../crm/contacts.js';
import { fieldValues, fillFields } from '../channels/templates.js';
import { getSettings } from '../settings/settings.js';
import { describeCase, pickCase } from './branch.js';
import type { ActionRegistry } from './actions.js';
import { durationMinutes, eventMatches, validateDefinition } from './definition.js';
import { validZone, waitUntilMoment } from './schedule.js';

export interface PreviewStep {
  nodeId: string;
  type: string;
  /** Plain-words description of what would happen at this step. */
  says: string;
}

export interface PreviewResult {
  steps: PreviewStep[];
  /** True if the contact would leave early because they already meet the goal. */
  exitsAtGoal: boolean;
}

function describeMinutes(total: number): string {
  const parts: string[] = [];
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/**
 * A dry run: walks one contact through a workflow without doing anything, so people can see
 * exactly which path they'd take before turning it on. Conditions use the contact as they
 * are now. For "wait until they..." steps, list the events to pretend happened in
 * `assumeEvents` (e.g. ["email.opened"]); otherwise the wait is assumed to time out.
 * Approval steps are assumed approved unless `assumeRejected` is set.
 */
export function previewWorkflow(
  ctx: Ctx,
  registry: ActionRegistry,
  definition: unknown,
  contactId: string,
  options: { assumeEvents?: string[]; splitBranch?: number; assumeRejected?: boolean } = {},
): PreviewResult {
  const def = validateDefinition(ctx, definition, registry);
  const contact = getContact(ctx, contactId);
  const settings = getSettings(ctx);
  const contactValues = fieldValues(ctx, contact, settings?.businessName ?? '');
  const matches = (filter: unknown) => {
    const { sql, params } = compileFilter(ctx, filter);
    return (
      ctx.db
        .prepare(`SELECT 1 FROM contacts c WHERE c.id = ? AND ${sql}`)
        .get(contactId, ...params) !== undefined
    );
  };
  if (def.exitWhen !== undefined && matches(def.exitWhen)) return { steps: [], exitsAtGoal: true };
  const nodes = new Map(def.nodes.map((n) => [n.id, n]));
  const steps: PreviewStep[] = [];
  let id: string | null = def.entry;
  while (id !== null) {
    const node = nodes.get(id);
    /* v8 ignore next -- validated above */
    if (node === undefined) break;
    switch (node.type) {
      case 'action':
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: registry.get(node.action)?.label ?? node.action,
        });
        id = node.action === 'stop_with_error' ? null : node.next;
        break;
      case 'wait':
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: `Wait ${describeMinutes(durationMinutes(node.duration))}`,
        });
        id = node.next;
        break;
      case 'wait_until': {
        const until = waitUntilMoment(node, contact.custom, settings?.timezone);
        const waits = until !== null && until > ctx.now();
        const day = until?.toLocaleString('en-GB', {
          dateStyle: 'long',
          timeStyle: 'short',
          timeZone: validZone(settings?.timezone),
        });
        const leaves = !waits && node.ifPassed === 'leave';
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: waits
            ? `Wait until ${String(day)}`
            : `${until === null ? 'Their date is empty' : `${String(day)} has passed`}: ${leaves ? 'leave the automation' : 'carry on'}`,
        });
        id = leaves ? null : node.next;
        break;
      }
      case 'condition': {
        const yes = matches(node.filter);
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: yes
            ? 'Condition is true: take the "yes" path'
            : 'Condition is false: take the "no" path',
        });
        id = yes ? node.yes : node.no;
        break;
      }
      case 'wait_for_event': {
        const happens = (options.assumeEvents ?? []).some((e) => eventMatches(node.eventType, e));
        const within = describeMinutes(durationMinutes(node.within));
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: happens
            ? `Waits for ${node.eventType}, and it happens within ${within}`
            : `Waits ${within} for ${node.eventType}, which doesn't happen`,
        });
        id = happens ? node.happened : node.timeout;
        break;
      }
      case 'branch': {
        // A preview has no run yet: it fills in what it can (the contact) and leaves the rest empty.
        const value = fillFields(node.value, contactValues);
        const i = pickCase(value, node.cases);
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: `Chooses a path by ${node.value}: ${i === -1 ? 'otherwise' : `it ${describeCase(node.cases[i] ?? { op: 'equals' })}`}`,
        });
        id = i === -1 ? node.otherwise : (node.cases[i]?.next ?? null);
        break;
      }
      case 'split': {
        const i = Math.min(options.splitBranch ?? 0, node.branches.length - 1);
        const branch = node.branches[i];
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: `A/B split: path ${i + 1} (${String(branch?.weight)}%)`,
        });
        id = branch?.next ?? null;
        break;
      }
      case 'approval': {
        const yes = options.assumeRejected !== true;
        steps.push({
          nodeId: node.id,
          type: node.type,
          says: `Asks you: "${node.question}", and you say ${yes ? 'yes' : 'no'}`,
        });
        id = yes ? node.approved : node.rejected;
        break;
      }
    }
  }
  return { steps, exitsAtGoal: false };
}
