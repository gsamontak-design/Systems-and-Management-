import { z } from 'zod';
import { SamError } from '../errors.js';
import { TICKET_PRIORITIES, TICKET_STATUSES } from '../service/tickets.js';
import { can, type User } from '../team/users.js';
import { timestamp, type Ctx } from './context.js';
import { DEAL_SORTS, dealFilterFields } from './deals.js';
import { notFound, parseInput } from './validation.js';

/**
 * Saved views of the Deals and Support screens: a name for a set of filters (and a pipeline and
 * an order), kept for the person who made it or shared with the team.
 */
const settingsSchema = z
  .object({
    ...dealFilterFields,
    pipelineId: z.string().min(1).optional(),
    sort: z.enum(DEAL_SORTS).optional(),
  })
  .strict();

const ticketSettings = z
  .object({
    /** Waiting on us (the default), everything, or one status. */
    show: z.enum(['all', ...TICKET_STATUSES]).optional(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    /** "me" is whoever looks at the view. */
    who: z.enum(['me', 'nobody']).optional(),
    typeId: z.string().min(1).optional(),
    tag: z.string().trim().min(1).max(50).optional(),
    upset: z.literal(true).optional(),
  })
  .strict();

const about = {
  name: z.string().trim().min(1).max(60),
  shared: z.boolean().optional(),
};
const viewSchema = z.discriminatedUnion('screen', [
  z.object({ screen: z.literal('deals'), settings: settingsSchema, ...about }).strict(),
  z.object({ screen: z.literal('tickets'), settings: ticketSettings, ...about }).strict(),
]);
export type ViewScreen = z.infer<typeof viewSchema>['screen'];
export type SavedViewInput = z.input<typeof viewSchema>;

export interface SavedView {
  id: string;
  name: string;
  settings: z.output<typeof settingsSchema> | z.output<typeof ticketSettings>;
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
    canDelete: madeBy === user.id || (r.user_id === null && can(user, 'configure')),
  };
}

/** The views this person can open: their own and the team's, by name. */
export function listSavedViews(ctx: Ctx, screen: ViewScreen, user: Viewer): SavedView[] {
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
