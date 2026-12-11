import type { Ctx } from '../crm/context.js';
import { getWorkflow } from './store.js';

/**
 * The "when an automation fails" automation (like n8n's error workflow): when any other
 * automation's run fails, this one starts for the same contact, with what failed in
 * {{trigger.workflowName}}, {{trigger.step}} and {{trigger.error}}. Kept in workspace_meta.
 */
const KEY = 'error_automation';

export function getErrorAutomation(ctx: Ctx): string | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row?.value ?? null;
}

/** Chooses the automation to start when another fails, or null for none. */
export function setErrorAutomation(ctx: Ctx, workflowId: string | null): string | null {
  if (workflowId === null) {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
    return null;
  }
  const wf = getWorkflow(ctx, workflowId);
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, wf.id);
  return wf.id;
}
