import { z } from 'zod';
import { SamError } from '../errors.js';
import { can, type User } from '../team/users.js';
import { timestamp, type Ctx } from './context.js';
import { DEAL_SORTS, dealFilterFields } from './deals.js';
import { notFound, parseInput } from './validation.js';

/**
 * Saved views of the Deals screen: a name for a pipeline, a set of filters and an order, kept
 * for the person who made it or shared with the team.
 */
const settingsSchema = z
  .object({
    ...dealFilterFields,
    pipelineId: z.string().min(1).optional(),
    sort: z.enum(DEAL_SORTS).optional(),
  })
  .strict();

const viewSchema = z
  .object({
    screen: z.literal('deals'),
    name: z.string().trim().min(1).max(60),
    settings: settingsSchema,
    shared: z.boolean().optional(),
  })
  .strict();
export type SavedViewInput = z.input<typeof viewSchema>;

export interface SavedView {
  id: string;
  name: string;
  settings: z.output<typeof settingsSchema>;
  shared: boolean;
  /** Whether the person asking may delete it. */
  canDelete: boolean;
}

interface ViewRow {
  id: string;
  name: string;
  /** The settings, plus who made it (`madeBy`): a shared view has no user_id to say so. */
  settings: string;
  user_id: string | null;
}

type Viewer = Pick<User, 'id' | 'role'>;

function fromRow(r: ViewRow, user: Viewer): SavedView {
  const { madeBy, ...settings } = JSON.parse(r.settings) as SavedView['settings'] & {
    madeBy: string;
  };
  return {
    id: r.id,
    name: r.name,
    settings,
    shared: r.user_id === null,
    canDelete: madeBy === user.id || (r.user_id === null && can(user.role, 'configure')),
  };
}

/** The views this person can open: their own and the team's, by name. */
export function listSavedViews(ctx: Ctx, screen: 'deals', user: Viewer): SavedView[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM saved_views WHERE screen = ? AND (user_id IS NULL OR user_id = ?)
       ORDER BY lower(name), id`,
    )
    .all(screen, user.id) as ViewRow[];
  return rows.map((r) => fromRow(r, user));
}

export function saveView(ctx: Ctx, input: SavedViewInput, user: Viewer): SavedView {
  const v = parseInput(viewSchema, input, 'view');
  const taken = listSavedViews(ctx, v.screen, user).some(
    (x) => x.name.toLowerCase() === v.name.toLowerCase(),
  );
  if (taken) throw new SamError('CONFLICT', `There is already a view called "${v.name}"`);
  const row: ViewRow = {
    id: ctx.newId(),
    name: v.name,
    settings: JSON.stringify({ ...v.settings, madeBy: user.id }),
    user_id: v.shared === true ? null : user.id,
  };
  ctx.db
    .prepare(
      `INSERT INTO saved_views (id, screen, name, settings, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, v.screen, row.name, row.settings, row.user_id, timestamp(ctx));
  return fromRow(row, user);
}

/** Deletes a view: your own, or a shared one if you made it or run the workspace. */
export function deleteSavedView(ctx: Ctx, id: string, user: Viewer): void {
  // Someone else's private view is reported as missing, not as forbidden.
  const row = ctx.db
    .prepare('SELECT * FROM saved_views WHERE id = ? AND (user_id IS NULL OR user_id = ?)')
    .get(id, user.id) as ViewRow | undefined;
  if (row === undefined) throw notFound('View', id);
  if (!fromRow(row, user).canDelete) {
    throw new SamError(
      'FORBIDDEN',
      'Only the person who made this view, an admin or an owner can delete it',
    );
  }
  ctx.db.prepare('DELETE FROM saved_views WHERE id = ?').run(id);
}
