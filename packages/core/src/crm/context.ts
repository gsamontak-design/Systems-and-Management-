import type { Statement } from 'better-sqlite3';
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
  /**
   * Set while history from another program is moved in, with `now` at the moment it really
   * happened. What it records is history: it starts no automation and is not sent on.
   */
  past?: boolean | undefined;
  /**
   * Set while a change the AI worked out is being made, to the name to show for it, e.g.
   * "AI (approved by Ann)". Field history and new records are then marked as the AI's.
   */
  ai?: string | undefined;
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

const kept = new WeakMap<Db, Map<string, Statement>>();

/**
 * A prepared statement kept for next time, for the few that run once per record in an import
 * (preparing one takes longer than running it). Only call .get, .all or .run on it.
 */
export function hot(ctx: Ctx, sql: string): Statement {
  const own = kept.get(ctx.db) ?? new Map<string, Statement>();
  kept.set(ctx.db, own);
  const statement = own.get(sql) ?? ctx.db.prepare(sql);
  own.set(sql, statement);
  return statement;
}
