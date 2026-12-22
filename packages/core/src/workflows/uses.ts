import type { Ctx } from '../crm/context.js';
import type { WorkflowDefinition } from './definition.js';

/**
 * The automations as they can still run: the newest version of each, the one running while
 * a change waits for a colleague's yes, and older versions someone is part-way through. Asked before something they use is deleted.
 */
export function liveDefinitions(ctx: Ctx): { name: string; definition: WorkflowDefinition }[] {
  const rows = ctx.db
    .prepare(
      `SELECT w.name, v.definition FROM workflows w JOIN workflow_versions v ON v.workflow_id = w.id
       WHERE v.version IN (w.current_version, w.live_version) OR EXISTS (SELECT 1 FROM enrollments e
         WHERE e.workflow_id = w.id AND e.version = v.version AND e.status = 'active')
       ORDER BY w.name`,
    )
    .all() as { name: string; definition: string }[];
  return rows.map((r) => ({
    name: r.name,
    definition: JSON.parse(r.definition) as WorkflowDefinition,
  }));
}
