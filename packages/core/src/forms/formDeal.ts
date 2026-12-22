import { isSamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { createDeal, getDeal, updateDeal } from '../crm/deals.js';
import { listPipelines } from '../crm/pipelines.js';

/**
 * Deal questions in forms: "What do you need?" and "What is your budget?" fill in a deal. An
 * entry fills the gaps of the person's open deal in the chosen pipeline, or makes a new one.
 */
export const DEAL_TARGET = /^deal\.(name|amount|custom\.[a-z][a-z0-9_]{0,62})$/;

interface DealForm {
  name: string;
  fields: readonly { key: string; type: string; saveTo?: string | undefined }[];
  deal?: { pipelineId: string } | null | undefined;
}

/** What is wrong with the form's deal settings, in plain words. */
export function checkDealSettings(ctx: Ctx, form: DealForm): string[] {
  const problems: string[] = [];
  const customs = new Map(listCustomFields(ctx, 'deal').map((d) => [d.key, d]));
  const { deal } = form;
  if (deal != null && !listPipelines(ctx).some((p) => p.id === deal.pipelineId)) {
    problems.push('the pipeline for its deals does not exist any more');
  }
  for (const f of form.fields) {
    if (f.saveTo === undefined || !DEAL_TARGET.test(f.saveTo)) continue;
    if (deal == null) {
      problems.push(`field "${f.key}" fills in a deal, so choose a pipeline for the deals`);
    }
    if (f.saveTo === 'deal.amount' && f.type !== 'number') {
      problems.push(`field "${f.key}" saves to the deal's amount, so it must ask for a number`);
    }
    const key = f.saveTo.startsWith('deal.custom.') ? f.saveTo.slice(12) : null;
    if (key === null) continue;
    const def = customs.get(key);
    if (def === undefined) {
      problems.push(`field "${f.key}" saves to unknown deal field ${key}`);
    } else if (def.formula != null) {
      problems.push(`field "${f.key}" saves to a calculated field, which fills itself in`);
    } else if (f.type === 'choices' && def.type !== 'text') {
      problems.push(`field "${f.key}" can have several answers, so it needs a text field`);
    }
  }
  return problems;
}

/** Makes or fills in the deal. `values` holds the answers by where they are saved. */
export function dealFromForm(
  ctx: Ctx,
  form: DealForm & { deal: { pipelineId: string } },
  contactId: string,
  values: ReadonlyMap<string, string | number | boolean>,
): void {
  const contact = getContact(ctx, contactId);
  const who =
    [contact.firstName, contact.lastName].filter((n) => n !== null).join(' ') ||
    (contact.email ?? 'a customer');
  const amount = values.get('deal.amount');
  const cents = typeof amount === 'number' ? { amount: Math.round(amount * 100) / 100 } : {};
  const custom = Object.fromEntries(
    [...values].flatMap(([k, v]) => (k.startsWith('deal.custom.') ? [[k.slice(12), v]] : [])),
  );
  const open = ctx.db
    .prepare(
      `SELECT id FROM deals WHERE contact_id = ? AND pipeline_id = ? AND closed_at IS NULL
         AND archived_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(contactId, form.deal.pipelineId) as { id: string } | undefined;
  try {
    if (open === undefined) {
      const what = String(values.get('deal.name') ?? form.name).slice(0, 150);
      createDeal(ctx, {
        name: `${what}: ${who}`.slice(0, 200),
        pipelineId: form.deal.pipelineId,
        contactId,
        ...cents,
        custom,
      });
      return;
    }
    const deal = getDeal(ctx, open.id);
    const gaps = Object.fromEntries(
      Object.entries(custom).filter(([k]) => deal.custom[k] === undefined),
    );
    const fill = {
      ...(deal.amountCents === null ? cents : {}),
      ...(Object.keys(gaps).length === 0 ? {} : { custom: gaps }),
    };
    if (Object.keys(fill).length > 0) updateDeal(ctx, deal.id, fill);
  } catch (error) {
    // The entry is saved either way; a person makes the deal when something doesn't fit.
    if (!isSamError(error)) throw error;
    createTask(ctx, {
      title: `Add the deal from the form “${form.name}” for ${who}`.slice(0, 200),
      details: `SAM could not fill it in: ${error.message}`.slice(0, 5000),
      contactId,
      priority: 'high',
    });
  }
}
