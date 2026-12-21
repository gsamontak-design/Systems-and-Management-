import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { getWorkflow } from '../workflows/store.js';
import { enrollContact } from '../workflows/engine.js';
import { LIFECYCLE_STAGES, setContactArchived, updateContact } from './contacts.js';
import type { Ctx } from './context.js';
import { checkOwner } from './owners.js';
import { addToList, handPickedList } from './segments.js';
import { parseInput } from './validation.js';

/**
 * Changing many contacts at once (like the bulk edit in HubSpot and Salesforce list views):
 * give them an owner, move them to a stage, start an automation for them, put them in a
 * hand-picked list, or archive them.
 * Each person is changed on their own, so one who can't be (say, already in that
 * automation) is listed with the reason and the rest still change.
 */
const bulkSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(1000),
    change: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('owner'), ownerId: z.string().min(1).nullable() }).strict(),
      z.object({ kind: z.literal('stage'), lifecycleStage: z.enum(LIFECYCLE_STAGES) }).strict(),
      z.object({ kind: z.literal('archive'), archived: z.boolean() }).strict(),
      z.object({ kind: z.literal('automation'), workflowId: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('list'), segmentId: z.string().min(1) }).strict(),
    ]),
  })
  .strict();
export type BulkContactsInput = z.input<typeof bulkSchema>;

export interface BulkResult {
  changed: number;
  skipped: { id: string; reason: string }[];
}

export function bulkContacts(ctx: Ctx, input: BulkContactsInput): BulkResult {
  const v = parseInput(bulkSchema, input, 'change to many contacts');
  const ids = [...new Set(v.ids)];
  const c = v.change;
  // Problems with the change itself stop it before anyone is touched.
  if (c.kind === 'owner') checkOwner(ctx, c.ownerId);
  if (c.kind === 'automation') {
    const wf = getWorkflow(ctx, c.workflowId);
    if (wf.status !== 'active') {
      throw new SamError('VALIDATION', `Turn on "${wf.name}" first`);
    }
  }
  if (c.kind === 'list') handPickedList(ctx, c.segmentId);
  const result: BulkResult = { changed: 0, skipped: [] };
  ctx.db.transaction(() => {
    for (const id of ids) {
      try {
        // Each one is its own savepoint, so a failure undoes only that person.
        ctx.db.transaction(() => {
          if (c.kind === 'owner') updateContact(ctx, id, { ownerId: c.ownerId });
          else if (c.kind === 'stage') updateContact(ctx, id, { lifecycleStage: c.lifecycleStage });
          else if (c.kind === 'list') addToList(ctx, { id: c.segmentId, contactIds: [id] });
          else if (c.kind === 'archive') setContactArchived(ctx, id, c.archived);
          else enrollContact(ctx, c.workflowId, id);
        })();
        result.changed++;
      } catch (e) {
        if (!isSamError(e)) throw e;
        result.skipped.push({ id, reason: e.message });
      }
    }
  })();
  return result;
}
