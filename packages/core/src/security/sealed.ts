import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { getCompany } from '../crm/companies.js';
import { personName } from '../crm/personName.js';
import { getContact } from '../crm/contacts.js';
import { getProject } from '../crm/projects.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import { getUser, type User } from '../team/users.js';

/**
 * Sealed clients: for work that may not be shared. A sealed contact, company or project, with
 * everything that hangs from it, is not there for people who aren't on its list (team/access.ts),
 * for any AI, web lookup or app outside SAM, and for SAM's own AI unless the owner allows that.
 */
export interface Sealed {
  id: string;
  kind: 'contact' | 'company' | 'project';
  recordId: string;
  name: string;
  /** The AI on this computer may read it. */
  aiMayRead: boolean;
  /** Who may see it, besides the owner. */
  people: { id: string; name: string }[];
  createdAt: string;
}
interface Row {
  id: string;
  contact_id: string | null;
  company_id: string | null;
  project_id: string | null;
  ai_may_read: number;
  people: string;
  created_at: string;
}

function fromRow(ctx: Ctx, r: Row): Sealed {
  const kind = r.contact_id !== null ? 'contact' : r.company_id !== null ? 'company' : 'project';
  const recordId = r.contact_id ?? r.company_id ?? r.project_id ?? '';
  return {
    id: r.id,
    kind,
    recordId,
    name: nameOf(ctx, kind, recordId),
    aiMayRead: r.ai_may_read === 1,
    people: (JSON.parse(r.people) as string[]).map((id) => ({ id, name: getUser(ctx, id).name })),
    createdAt: r.created_at,
  };
}

function nameOf(ctx: Ctx, kind: Sealed['kind'], id: string): string {
  if (kind === 'contact') return personName(getContact(ctx, id));
  return kind === 'company' ? getCompany(ctx, id).name : getProject(ctx, id).name;
}

const onlyOwner = (user: User) => {
  if (user.role !== 'owner') throw new SamError('FORBIDDEN', 'Only the owner can seal a client');
};

const sealSchema = z
  .object({
    kind: z.enum(['contact', 'company', 'project']),
    recordId: z.string().min(1).max(100),
    aiMayRead: z.boolean().default(false),
    people: z.array(z.string().min(1).max(100)).max(200).default([]),
  })
  .strict();

/** Every sealed client; the list itself is only for the owner. */
export function listSealed(ctx: Ctx, user: User): Sealed[] {
  onlyOwner(user);
  return (
    ctx.db.prepare('SELECT * FROM sealed_clients ORDER BY created_at DESC, id').all() as Row[]
  ).map((r) => fromRow(ctx, r));
}

/** Seals a client, or changes who may see one that is sealed. */
export function sealClient(ctx: Ctx, user: User, input: unknown): Sealed {
  onlyOwner(user);
  const v = parseInput(sealSchema, input, 'sealed client');
  const name = nameOf(ctx, v.kind, v.recordId);
  for (const id of v.people) getUser(ctx, id);
  // The kind is one of three words, checked above.
  const column = `${v.kind}_id`;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO sealed_clients (id, ${column}, ai_may_read, people, sealed_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (${column}) DO UPDATE SET ai_may_read = excluded.ai_may_read,
           people = excluded.people`,
      )
      .run(
        ctx.newId(),
        v.recordId,
        Number(v.aiMayRead),
        JSON.stringify([...new Set(v.people)]),
        user.name,
        timestamp(ctx),
      );
    audit(ctx, {
      action: 'sealed.saved',
      objectType: v.kind,
      objectId: v.recordId,
      summary: `Sealed ${name}: ${v.people.length === 0 ? 'only the owner sees it' : `${String(v.people.length)} of the team see it`}, and SAM’s own AI ${v.aiMayRead ? 'may' : 'may not'} read it`,
    });
  })();
  return fromRow(
    ctx,
    ctx.db.prepare(`SELECT * FROM sealed_clients WHERE ${column} = ?`).get(v.recordId) as Row,
  );
}

export function unsealClient(ctx: Ctx, user: User, id: string): void {
  onlyOwner(user);
  const row = ctx.db.prepare('SELECT * FROM sealed_clients WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Sealed client', id);
  const was = fromRow(ctx, row);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM sealed_clients WHERE id = ?').run(id);
    audit(ctx, {
      action: 'sealed.opened_up',
      objectType: was.kind,
      objectId: was.recordId,
      summary: `Took the seal off ${was.name}`,
    });
  })();
}

/** The seal on a record itself, for its page; null while it has none. */
export function sealOf(ctx: Ctx, kind: Sealed['kind'], recordId: string): Sealed | null {
  const row = ctx.db.prepare(`SELECT * FROM sealed_clients WHERE ${kind}_id = ?`).get(recordId) as
    Row | undefined;
  return row === undefined ? null : fromRow(ctx, row);
}

/** Writes down that somebody opened a sealed record. */
export function noteSealedOpened(ctx: Ctx, kind: Sealed['kind'], recordId: string): void {
  const seal = sealOf(ctx, kind, recordId);
  if (seal === null) return;
  audit(ctx, {
    action: 'sealed.opened',
    objectType: kind,
    objectId: recordId,
    summary: `${ctx.actor?.name ?? 'Somebody'} opened the sealed ${kind} ${seal.name}`,
  });
}

/**
 * The seal that covers a contact, by itself or by its company. `outside` counts every seal; for
 * SAM's own AI only those it may not read.
 */
export function sealedFor(
  ctx: Ctx,
  who: 'ai' | 'outside',
  about: { contactId?: string | null; companyId?: string | null },
): boolean {
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM sealed_clients s WHERE (@all = 1 OR s.ai_may_read = 0) AND (
           s.contact_id = @contact OR s.company_id = @company
           OR s.company_id = (SELECT company_id FROM contacts WHERE id = @contact)) LIMIT 1`,
      )
      .get({
        all: who === 'outside' ? 1 : 0,
        contact: about.contactId ?? null,
        company: about.companyId ?? null,
      }) !== undefined
  );
}

export const SEALED_FROM_AI = 'This client is sealed, so the AI may not read about them.';

/** Refuses before the AI on this computer reads about a client it may not read about. */
export function assertAiMayRead(ctx: Ctx, contactId: string | null): void {
  if (contactId !== null && sealedFor(ctx, 'ai', { contactId })) {
    throw new SamError('FORBIDDEN', SEALED_FROM_AI);
  }
}

/** A person as SAM's own AI sees through them (`ai`), or an AI or app outside SAM (`outside`). */
export function asSeenBy<U extends Pick<User, 'sealedOut'>>(
  ctx: Ctx,
  user: U,
  who: 'ai' | 'outside',
): U {
  const ids = ctx.db
    .prepare(`SELECT id FROM sealed_clients${who === 'ai' ? ' WHERE ai_may_read = 0' : ''}`)
    .pluck()
    .all() as string[];
  if (ids.length === 0) return user;
  return { ...user, sealedOut: [...new Set([...(user.sealedOut ?? []), ...ids])] };
}

/**
 * The last check before a text reaches the AI: whatever it was put together from, it may not
 * name a client the AI may not read about.
 */
export function assertNotAboutSealed(ctx: Ctx, text: string): void {
  const names = ctx.db
    .prepare(
      `SELECT lower(w) FROM (
         SELECT trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS w, c.first_name AS f, c.last_name AS l
           FROM contacts c JOIN sealed_clients s ON s.ai_may_read = 0 AND (s.contact_id = c.id OR s.company_id = c.company_id)
         UNION ALL SELECT c.email, 'x', 'x' FROM contacts c JOIN sealed_clients s ON s.ai_may_read = 0 AND (s.contact_id = c.id OR s.company_id = c.company_id)
         UNION ALL SELECT p.name, 'x', 'x' FROM companies p JOIN sealed_clients s ON s.ai_may_read = 0 AND s.company_id = p.id
         UNION ALL SELECT p.name, 'x', 'x' FROM projects p JOIN sealed_clients s ON s.ai_may_read = 0 AND s.project_id = p.id
       ) WHERE length(w) >= 4 AND f IS NOT NULL AND l IS NOT NULL`,
    )
    .pluck()
    .all() as string[];
  if (names.length === 0) return;
  const said = text.toLowerCase();
  if (names.some((n) => said.includes(n))) throw new SamError('FORBIDDEN', SEALED_FROM_AI);
}
