import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields, OBJECT_TYPES, type ObjectType } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import { audit } from './audit.js';
import {
  getUser,
  listUsers,
  requireTeamManager,
  SEES,
  type Permission,
  type Sees,
  type User,
} from './users.js';

/**
 * Roles: what people may do, which records they see and which fields are kept from them.
 * SAM's own "Staff" and "Viewer" can be limited too; what they may do stays fixed. Owners and
 * admins always see everything, and only owners manage the team, so nobody can lock the
 * owner out or give themselves more.
 */
export interface TeamRole {
  id: string;
  name: string;
  /** One of SAM's own: its name and what it may do can't be changed. */
  builtIn: boolean;
  permissions: Permission[];
  sees: Sees;
  hiddenFields: string[];
  /** The names of the people who have it. */
  people: string[];
}

interface RoleRow {
  id: string;
  name: string;
  permissions: string;
  sees: Sees;
  hidden_fields: string;
}

const BUILT_IN = ['staff', 'viewer'];
/** What a role of the business's own can be given. Looking is always included. */
export const ROLE_PERMISSIONS = ['write', 'delete', 'send', 'automate', 'configure'] as const;

/** Fields that can be hidden besides the business's own ones. */
const PLAIN_FIELDS: Record<string, string> = {
  notes: 'Notes on contacts, companies and deals',
  'deal.amount': 'Deal amounts',
};

const OBJECT_NAMES: Record<ObjectType, string> = {
  contact: 'Contacts',
  company: 'Companies',
  deal: 'Deals',
  task: 'Tasks',
  activity: 'Calls and meetings',
  ticket: 'Tickets',
  quote: 'Quotes',
  invoice: 'Invoices',
};

/** Every field that can be hidden, as people know it. */
export function hideableFields(ctx: Ctx): { key: string; label: string }[] {
  return [
    ...Object.entries(PLAIN_FIELDS).map(([key, label]) => ({ key, label })),
    ...OBJECT_TYPES.flatMap((o) =>
      listCustomFields(ctx, o)
        // One that must be filled in can't be hidden from whoever has to fill it in.
        .filter((f) => !f.required)
        .map((f) => ({
          key: `${o}.custom.${f.key}`,
          label: `${OBJECT_NAMES[o]}: ${f.label}`,
        })),
    ),
  ];
}

const roleSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    permissions: z.array(z.enum(ROLE_PERMISSIONS)).max(ROLE_PERMISSIONS.length),
    sees: z.enum(SEES),
    hiddenFields: z.array(z.string().min(1).max(100)).max(200),
  })
  .strict();
export type RoleInput = z.input<typeof roleSchema>;

export function listRoles(ctx: Ctx): TeamRole[] {
  const users = listUsers(ctx);
  const rows = ctx.db
    .prepare("SELECT * FROM roles ORDER BY id NOT IN ('staff', 'viewer'), name")
    .all() as RoleRow[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    builtIn: BUILT_IN.includes(r.id),
    permissions: JSON.parse(r.permissions) as Permission[],
    sees: r.sees,
    hiddenFields: JSON.parse(r.hidden_fields) as string[],
    people: users.filter((u) => u.roleId === r.id).map((u) => u.name),
  }));
}

function getRole(ctx: Ctx, id: string): TeamRole {
  const role = listRoles(ctx).find((r) => r.id === id);
  if (role === undefined) throw new SamError('NOT_FOUND', 'That role is gone');
  return role;
}

/** Makes a role (no id) or changes one. SAM's own keep their name and what they may do. */
export function saveRole(ctx: Ctx, input: RoleInput, id?: string): TeamRole {
  requireTeamManager(ctx);
  const before = id === undefined ? null : getRole(ctx, id);
  const v = parseInput(roleSchema, input, 'role');
  const name = before?.builtIn === true ? before.name : v.name;
  const permissions =
    before?.builtIn === true
      ? before.permissions
      : ['read', ...ROLE_PERMISSIONS.filter((p) => v.permissions.includes(p))];
  const known = new Set(hideableFields(ctx).map((f) => f.key));
  // A field deleted since stays harmlessly in the list until the role is saved again.
  const hidden = [...new Set(v.hiddenFields)].filter((f) => known.has(f)).sort();
  if (
    (v.sees !== 'all' || hidden.length > 0) &&
    permissions.some((p) => p === 'automate' || p === 'configure')
  ) {
    throw new SamError(
      'VALIDATION',
      'A role that hides records or fields can’t also change settings or automations, because those reach everything',
    );
  }
  const taken = ctx.db
    .prepare('SELECT 1 FROM roles WHERE name = ? AND id <> ?')
    .get(name, id ?? '');
  if (taken !== undefined || ['owner', 'admin'].includes(name.toLowerCase())) {
    throw new SamError('CONFLICT', `There is already a role called ${name}`);
  }
  const roleId = id ?? ctx.newId();
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO roles (id, name, permissions, sees, hidden_fields, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, permissions = excluded.permissions,
           sees = excluded.sees, hidden_fields = excluded.hidden_fields, updated_at = excluded.updated_at`,
      )
      .run(roleId, name, JSON.stringify(permissions), v.sees, JSON.stringify(hidden), at, at);
    audit(ctx, {
      action: before === null ? 'role.created' : 'role.changed',
      objectType: 'role',
      objectId: roleId,
      summary: `${before === null ? 'Made' : 'Changed'} the role ${name}`,
      details: { permissions, sees: v.sees, hiddenFields: hidden },
    });
  })();
  return getRole(ctx, roleId);
}

/** Deletes a role nobody has. */
export function deleteRole(ctx: Ctx, id: string): void {
  requireTeamManager(ctx);
  const role = getRole(ctx, id);
  if (role.builtIn) throw new SamError('VALIDATION', `${role.name} is one of SAM’s own roles`);
  if (role.people.length > 0) {
    throw new SamError(
      'CONFLICT',
      `Give ${role.people.join(', ')} another role first, then delete ${role.name}`,
    );
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM roles WHERE id = ?').run(id);
    audit(ctx, {
      action: 'role.deleted',
      objectType: 'role',
      objectId: id,
      summary: `Deleted the role ${role.name}`,
    });
  })();
}

const accessSchema = z
  .object({
    /** Null goes back to what their role says. */
    sees: z.enum(SEES).nullable(),
    team: z.string().trim().max(60).nullable(),
  })
  .strict();

/** What one person sees, when it differs from their role, and which team they are in. */
export function setUserAccess(ctx: Ctx, id: string, input: z.input<typeof accessSchema>): User {
  requireTeamManager(ctx);
  const user = getUser(ctx, id);
  const v = parseInput(accessSchema, input, 'access');
  if ((user.role === 'owner' || user.role === 'admin') && v.sees !== null && v.sees !== 'all') {
    throw new SamError('VALIDATION', 'Owners and admins always see everything');
  }
  const team = v.team === '' ? null : v.team;
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE users SET sees = ?, team = ?, updated_at = ? WHERE id = ?')
      .run(v.sees, team, timestamp(ctx), id);
    audit(ctx, {
      action: 'user.access_changed',
      objectType: 'user',
      objectId: id,
      summary: `Changed what ${user.name} sees`,
      details: { sees: v.sees, team },
    });
  })();
  return getUser(ctx, id);
}
