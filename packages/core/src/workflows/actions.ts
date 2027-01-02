import { SEALED_FROM_AI, sealedFor } from '../security/sealed.js';
import { z } from 'zod';
import { findTeamMember, nextLeadOwner } from '../crm/owners.js';
import { territoryOwner } from '../crm/territories.js';
import { createTask, TASK_PRIORITIES } from '../crm/activities.js';
import { createDeal } from '../crm/deals.js';
import { getContact, LIFECYCLE_STAGES, updateContact } from '../crm/contacts.js';
import { fillFields } from '../channels/templates.js';
import { stepValues } from './values.js';
import { registerFlowSteps } from './flowSteps.js';
import { registerTidyStep } from './tidy.js';
import { registerForEach } from './forEach.js';
import { registerLookupSteps } from './lookupTables.js';
import { registerWebhookReply } from './webhookReply.js';
import { createTicket, findTicketBySource, TICKET_PRIORITIES } from '../service/tickets.js';
import type { Ctx } from '../crm/context.js';
import { EVENT_TYPE_PATTERN, recordEvent } from '../events/events.js';

/**
 * Thrown by an action that can't run yet but isn't broken (e.g. the hourly sending limit
 * is reached). The workflow waits until `retryAt` and tries again, without using up a retry.
 */
export class RetryLater extends Error {
  constructor(
    message: string,
    readonly retryAt: Date,
  ) {
    super(message);
    this.name = 'RetryLater';
  }
}

/** Thrown by the "Stop with an error" step: the run fails at once, with no more tries. */
export class StopRun extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StopRun';
  }
}

/** What an action receives when it runs for one contact. */
export interface ActionContext {
  /** Changes made through this ctx are recorded as the workflow's. */
  ctx: Ctx;
  contactId: string;
  workflowId: string;
  enrollmentId: string;
  /**
   * Unique per enrollment and step. Actions that talk to the outside world (email, SMS,
   * webhooks) pass it on so a retry never sends twice.
   */
  stepKey: string;
  /**
   * The {{tag}} values this step can use: the contact's fields, what started the run and
   * what earlier steps made (see values.ts). Missing outside a run.
   */
  values?: Record<string, string>;
}

export interface ActionDefinition<P extends z.ZodType = z.ZodType> {
  name: string;
  /** Short, plain words for the canvas, e.g. "Update contact". */
  label: string;
  description: string;
  params: P;
  run: (
    ac: ActionContext,
    params: z.output<P>,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /**
   * What must be set up first for this step to work, in plain words ("Connect Slack in
   * Settings > Connections"), or null when it is ready.
   */
  needs?: (ctx: Ctx) => string | null;
  /**
   * What the settings name that isn't in this workspace (a table, a column), in plain words,
   * or null. Asked when an automation is saved or switched on.
   */
  check?: (ctx: Ctx, params: z.output<P>) => string | null;
}

/** Steps that hand something to another company's app or to any address. */
const TO_OTHER_APPS =
  /^(web_request|sheets_add_row|notion_add_page|airtable_add_record|(slack|teams|discord)_message)$/;

/** A sealed client's details go to no other app, and to the AI only where the owner allows it. */
function assertNotSealed(ac: ActionContext, name: string): void {
  if (TO_OTHER_APPS.test(name) && sealedFor(ac.ctx, 'outside', { contactId: ac.contactId })) {
    throw new StopRun('This client is sealed, so nothing about them goes to other apps');
  }
  if (name.startsWith('ai_') && sealedFor(ac.ctx, 'ai', { contactId: ac.contactId })) {
    throw new StopRun(SEALED_FROM_AI);
  }
}

export class ActionRegistry {
  private readonly actions = new Map<string, ActionDefinition>();

  register<P extends z.ZodType>(action: ActionDefinition<P>): this {
    if (this.actions.has(action.name))
      throw new Error(`Action "${action.name}" is already registered`);
    this.actions.set(action.name, {
      ...action,
      run: (ac, params) => {
        assertNotSealed(ac, action.name);
        return action.run(ac, params as z.output<P>);
      },
    } as ActionDefinition);
    return this;
  }

  /** Adds something these steps need set up first (see `needs`). */
  addNeed(names: readonly string[], need: (ctx: Ctx) => string | null): this {
    for (const name of names) {
      const action = this.actions.get(name);
      if (action === undefined) throw new Error(`Action "${name}" is not registered`);
      const before = action.needs;
      this.actions.set(name, { ...action, needs: (ctx) => before?.(ctx) ?? need(ctx) });
    }
    return this;
  }

  /** Everything still to set up for these steps to work, once each. */
  needsFor(ctx: Ctx, names: readonly string[]): string[] {
    const out = new Set<string>();
    for (const name of new Set(names)) {
      const need = this.actions.get(name)?.needs?.(ctx);
      if (need !== null && need !== undefined) out.add(need);
    }
    return [...out];
  }

  get(name: string): ActionDefinition | undefined {
    return this.actions.get(name);
  }

  list(): ActionDefinition[] {
    return [...this.actions.values()];
  }
}

const updateContactParams = z
  .object({
    firstName: z.string().trim().min(1).max(100).optional(),
    lastName: z.string().trim().min(1).max(100).optional(),
    source: z.string().trim().min(1).max(100).optional(),
    lifecycleStage: z.enum(LIFECYCLE_STAGES).optional(),
    custom: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'set at least one field');

/** The CRM actions every workspace has. Channels (email, SMS, webhooks) are added in Phase 4. */
export function builtInActions(): ActionRegistry {
  const registry = new ActionRegistry()
    .register({
      name: 'update_contact',
      label: 'Update contact',
      description: 'Change fields on the contact, such as lifecycle stage or a custom field.',
      params: updateContactParams,
      run: ({ ctx, contactId }, params) => {
        updateContact(ctx, contactId, params);
        return { updated: Object.keys(params) };
      },
    })
    .register({
      name: 'create_deal',
      label: 'Create deal',
      description: 'Open a new deal for the contact.',
      params: z
        .object({
          name: z.string().trim().min(1).max(200),
          amount: z.number().nonnegative().optional(),
          currency: z
            .string()
            .regex(/^[A-Za-z]{3}$/)
            .optional(),
          pipelineId: z.string().min(1).optional(),
          stageId: z.string().min(1).optional(),
        })
        .strict(),
      run: ({ ctx, contactId }, params) => {
        const contact = ctx.db
          .prepare('SELECT company_id FROM contacts WHERE id = ?')
          .get(contactId) as { company_id: string | null } | undefined;
        const companyId = contact?.company_id ?? null;
        const deal = createDeal(ctx, {
          ...params,
          contactId,
          ...(companyId === null ? {} : { companyId }),
        });
        return { dealId: deal.id };
      },
    })
    .register({
      name: 'record_event',
      label: 'Mark a milestone',
      description: 'Add a custom event to the contact timeline, e.g. "onboarding.finished".',
      params: z
        .object({
          type: z.string().regex(EVENT_TYPE_PATTERN),
          properties: z.record(z.string(), z.unknown()).optional(),
        })
        .strict(),
      run: ({ ctx, contactId, stepKey }, params) => {
        const event = recordEvent(ctx, {
          type: params.type,
          contactId,
          source: 'workflow',
          properties: params.properties ?? {},
          idempotencyKey: `wf:${stepKey}`,
        });
        return { eventId: event.id };
      },
    })
    .register({
      name: 'create_task',
      label: 'Create a task',
      description: 'Add a to-do on the contact, e.g. "Call to follow up", due in a few days.',
      params: z
        .object({
          title: z.string().trim().min(1).max(200),
          dueInDays: z.number().int().min(0).max(365).optional(),
          priority: z.enum(TASK_PRIORITIES).optional(),
        })
        .strict(),
      run: (ac, params) => {
        const { ctx, contactId } = ac;
        const due =
          params.dueInDays === undefined
            ? null
            : new Date(ctx.now().getTime() + params.dueInDays * 86_400_000).toISOString();
        const task = createTask(ctx, {
          title: fillFields(params.title, stepValues(ac)).slice(0, 200) || params.title,
          contactId,
          ...(due === null ? {} : { dueAt: due, remindAt: due }),
          ...(params.priority === undefined ? {} : { priority: params.priority }),
        });
        return { taskId: task.id };
      },
    })
    .register({
      name: 'create_ticket',
      label: 'Open a ticket',
      description: 'Open a support ticket for the contact, e.g. when a complaint form arrives.',
      params: z
        .object({
          subject: z.string().trim().min(1).max(300),
          priority: z.enum(TICKET_PRIORITIES).optional(),
          assignee: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
      run: (ac, params) => {
        const { ctx, contactId, stepKey } = ac;
        // The step key makes a retried step find its ticket instead of opening another.
        const sourceRef = `wf:${stepKey}`;
        const ticket =
          findTicketBySource(ctx, sourceRef) ??
          createTicket(ctx, {
            subject: fillFields(params.subject, stepValues(ac)).slice(0, 300) || params.subject,
            contactId,
            channel: 'manual',
            sourceRef,
            ...(params.priority === undefined ? {} : { priority: params.priority }),
            ...(params.assignee === undefined ? {} : { assignee: params.assignee }),
          });
        return { ticketId: ticket.id, number: ticket.number };
      },
    })
    .register({
      name: 'assign_owner',
      label: 'Give the contact an owner',
      description:
        'Make a team member the owner of the contact. Name someone, or leave it empty to use your territories, then share contacts out in turn (Team > Share out new leads); a contact who already has an owner keeps them then.',
      params: z
        .object({
          person: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
      run: ({ ctx, contactId }, params) => {
        if (params.person !== undefined) {
          const row = findTeamMember(ctx, params.person);
          updateContact(ctx, contactId, { ownerId: row.id });
          return { ownerId: row.id };
        }
        const contact = getContact(ctx, contactId);
        if (contact.ownerId !== null) return { ownerId: contact.ownerId };
        const next = territoryOwner(ctx, contact, contact.companyId) ?? nextLeadOwner(ctx);
        if (next !== null) updateContact(ctx, contactId, { ownerId: next });
        return { ownerId: next };
      },
    })
    .register({
      name: 'notify_team',
      label: 'Notify the team',
      description: 'Post a note on the contact timeline for the team to see.',
      params: z.object({ message: z.string().trim().min(1).max(1000) }).strict(),
      run: (ac, params) => {
        const { ctx, contactId, stepKey } = ac;
        recordEvent(ctx, {
          type: 'team.notified',
          contactId,
          source: 'workflow',
          properties: { message: fillFields(params.message, stepValues(ac)).slice(0, 4000) },
          idempotencyKey: `wf:${stepKey}`,
        });
        return undefined;
      },
    })
    .register({
      name: 'stop_with_error',
      label: 'Stop with an error',
      description:
        'End the run here as failed, with a message saying why, e.g. "No budget given by {{fullName}}". It is not tried again, and the "when an automation fails" automation starts.',
      params: z.object({ message: z.string().trim().min(1).max(1000) }).strict(),
      run: (ac, params) => {
        throw new StopRun(
          fillFields(params.message, stepValues(ac)).trim().slice(0, 1000) || params.message,
        );
      },
    });
  return registerForEach(
    registerWebhookReply(registerLookupSteps(registerTidyStep(registerFlowSteps(registry)))),
  );
}
