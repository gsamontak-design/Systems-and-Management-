import { z } from 'zod';
import { addNote } from '../crm/activities.js';
import { listDeals, moveDeal } from '../crm/deals.js';
import { getPipeline } from '../crm/pipelines.js';
import { fillFields } from '../channels/templates.js';
import { addDays, businessToday } from '../revenue/documents.js';
import { createFieldJob } from '../service/fieldJobs.js';
import { SamError, isSamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import type { ActionRegistry } from './actions.js';
import { contactRuns, enrollContact, stopEnrollment } from './engine.js';
import { listWorkflows } from './store.js';
import { stepValues } from './values.js';

/**
 * Steps that work with other automations, notes and deals (like HubSpot's "Enroll in
 * another workflow", "Unenroll from other workflows", "Create note" and "Edit deal
 * stage" actions, and n8n's "Execute workflow").
 */
function findAutomation(ctx: Ctx, nameOrId: string) {
  const want = nameOrId.trim().toLowerCase();
  const all = listWorkflows(ctx);
  const found =
    all.find((w) => w.id === nameOrId) ?? all.find((w) => w.name.toLowerCase() === want);
  if (found === undefined) {
    throw new SamError('VALIDATION', `There is no automation called "${nameOrId}"`);
  }
  return found;
}

export function registerFlowSteps(registry: ActionRegistry): ActionRegistry {
  return registry
    .register({
      name: 'start_automation',
      label: 'Start another automation',
      description:
        'Put the contact into another automation that is switched on, e.g. a nurture sequence after a sign-up. Name the automation.',
      params: z.object({ automation: z.string().trim().min(1).max(200) }).strict(),
      run: ({ ctx, contactId, workflowId }, params) => {
        const wf = findAutomation(ctx, params.automation);
        if (wf.id === workflowId) {
          throw new SamError('VALIDATION', 'An automation cannot start itself');
        }
        try {
          return { enrollmentId: enrollContact(ctx, wf.id, contactId).id, started: true };
        } catch (error) {
          // Already in it (or a retry of this step): nothing more to do.
          if (isSamError(error) && error.code === 'CONFLICT') return { started: false };
          throw error;
        }
      },
    })
    .register({
      name: 'stop_automations',
      label: 'Take out of other automations',
      description:
        'Take the contact out of other automations they are in, e.g. stop the sales sequence once they buy. Name one automation, or leave it empty for all others.',
      params: z.object({ automation: z.string().trim().min(1).max(200).optional() }).strict(),
      run: ({ ctx, contactId, workflowId }, params) => {
        const only =
          params.automation === undefined ? null : findAutomation(ctx, params.automation);
        const me = listWorkflows(ctx).find((w) => w.id === workflowId)?.name ?? 'an automation';
        let stopped = 0;
        for (const run of contactRuns(ctx, contactId)) {
          if (run.status !== 'active' || run.workflowId === workflowId) continue;
          if (only !== null && run.workflowId !== only.id) continue;
          stopEnrollment(ctx, run.id, `stopped by ${me}`);
          stopped += 1;
        }
        return { stopped };
      },
    })
    .register({
      name: 'add_note',
      label: 'Add a note',
      description: 'Write a note on the contact, e.g. "Asked for a brochure on {{trigger.page}}".',
      params: z.object({ text: z.string().trim().min(1).max(5000) }).strict(),
      run: (ac, params) => {
        const body = fillFields(params.text, stepValues(ac)).trim() || params.text;
        return { noteId: addNote(ac.ctx, { contactId: ac.contactId, body }).id };
      },
    })
    .register({
      name: 'move_deal',
      label: 'Move their deal',
      description:
        'Move the contact\'s newest open deal to a stage of its pipeline, named as on the board, e.g. "Proposal".',
      params: z.object({ stage: z.string().trim().min(1).max(100) }).strict(),
      run: ({ ctx, contactId }, params) => {
        const deal = listDeals(ctx, { contactId, limit: 100 })
          .items.filter((d) => d.closedAt === null)
          .at(-1);
        if (deal === undefined) return { dealId: null };
        const stage = getPipeline(ctx, deal.pipelineId).stages.find(
          (s) => s.name.toLowerCase() === params.stage.toLowerCase(),
        );
        if (stage === undefined) {
          throw new SamError(
            'VALIDATION',
            `The deal's pipeline has no stage called "${params.stage}"`,
          );
        }
        return { dealId: moveDeal(ctx, deal.id, stage.id).id, stageId: stage.id };
      },
    })
    .register({
      name: 'plan_visit',
      label: 'Plan a visit',
      description:
        'Plan a visit to the contact in so many days, for a person to give a time, e.g. "Yearly boiler service" in 365 days.',
      params: z
        .object({
          title: z.string().trim().min(1).max(200),
          inDays: z.number().int().min(0).max(730),
          minutes: z.number().int().min(5).max(1440).optional(),
          tellCustomer: z.boolean().optional(),
        })
        .strict(),
      run: (ac, params) => {
        const { ctx, contactId } = ac;
        const visit = createFieldJob(ctx, {
          title: fillFields(params.title, stepValues(ac)).slice(0, 200) || params.title,
          day: addDays(businessToday(ctx), params.inDays),
          contactId,
          ...(params.minutes === undefined ? {} : { minutes: params.minutes }),
          tellCustomer: params.tellCustomer === true,
        });
        return { visitId: visit.id };
      },
    });
}
