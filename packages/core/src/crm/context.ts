import type { Db } from '../db/database.js';
import { newId } from '../util/ids.js';

/** What every CRM operation needs. Tests swap in a fixed clock and id generator. */
export interface Ctx {
  db: Db;
  now: () => Date;
  newId: () => string;
  /**
   * Set while a workflow is acting, so the changes it makes are recorded as the workflow's
   * and can't re-trigger the same workflow in a loop.
   */
  origin?: { workflowId: string; enrollmentId: string } | undefined;
  /** Who is acting, for the activity log. Left out for SAM's own background jobs. */
  actor?: Actor | undefined;
  /** Set while a CSV import is running, so field history credits the import. */
  importing?: boolean | undefined;
}

export type ActorKind = 'user' | 'assistant' | 'mcp' | 'api' | 'workflow' | 'system';

export interface Actor {
  kind: ActorKind;
  /** The user (or API key) id, when there is one. */
  id: string | null;
  name: string | null;
}

export function createCtx(db: Db, overrides: Partial<Omit<Ctx, 'db'>> = {}): Ctx {
  return {
    db,
    now: overrides.now ?? (() => new Date()),
    newId: overrides.newId ?? newId,
  };
}

export function timestamp(ctx: Ctx): string {
  return ctx.now().toISOString();
}
