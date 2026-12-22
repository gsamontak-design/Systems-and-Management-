import { z } from 'zod';
import { SamError } from '../errors.js';
import { NAMES } from './aiUndo.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { logChanges } from './history.js';
import { notFound, parseInput } from './validation.js';

/**
 * Who people are to each other: husband and wife, parent and child, who sent whom. A link is
 * kept once and read from both sides, each with its own name.
 */
export interface LinkKind {
  id: string;
  /** What the first person is to the second ("Parent"), and the other way round ("Child"). */
  fromLabel: string;
  toLabel: string;
  builtIn: boolean;
  /** How many links are of this kind. */
  used: number;
}

export interface ContactLink {
  id: string;
  /** What the other person is to this one. */
  label: string;
  contactId: string;
  name: string;
  archived: boolean;
}

export function listLinkKinds(ctx: Ctx): LinkKind[] {
  return (
    ctx.db
      .prepare(
        `SELECT k.*, (SELECT count(*) FROM contact_links l WHERE l.kind_id = k.id) AS used
         FROM contact_link_kinds k ORDER BY k.position, k.id`,
      )
      .all() as {
      id: string;
      from_label: string;
      to_label: string;
      built_in: number;
      used: number;
    }[]
  ).map((r) => ({
    id: r.id,
    fromLabel: r.from_label,
    toLabel: r.to_label,
    builtIn: r.built_in === 1,
    used: r.used,
  }));
}

const labelSchema = z.string().trim().min(1).max(60);
const kindSchema = z.object({ fromLabel: labelSchema, toLabel: labelSchema.optional() }).strict();

/** Adds one of the business's own kinds of link. Without a second name both sides read alike. */
export function addLinkKind(ctx: Ctx, input: z.input<typeof kindSchema>): LinkKind {
  const v = parseInput(kindSchema, input, 'kind of link');
  const to = v.toLabel ?? v.fromLabel;
  const taken = new Set(
    listLinkKinds(ctx).flatMap((k) => [k.fromLabel.toLowerCase(), k.toLabel.toLowerCase()]),
  );
  const clash = [v.fromLabel, to].find((l) => taken.has(l.toLowerCase()));
  // Lists find people by these names, so each means one thing.
  if (clash !== undefined)
    throw new SamError('CONFLICT', `There is already a link called “${clash}”`);
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO contact_link_kinds (id, from_label, to_label, position)
       SELECT ?, ?, ?, max(position) + 1 FROM contact_link_kinds`,
    )
    .run(id, v.fromLabel, to);
  return { id, fromLabel: v.fromLabel, toLabel: to, builtIn: false, used: 0 };
}

export function deleteLinkKind(ctx: Ctx, id: string): void {
  const kind = listLinkKinds(ctx).find((k) => k.id === id);
  if (kind === undefined) throw notFound('Kind of link', id);
  if (kind.builtIn) throw new SamError('CONFLICT', 'This kind of link comes with SAM and stays');
  if (kind.used > 0) {
    throw new SamError(
      'CONFLICT',
      `${String(kind.used)} ${kind.used === 1 ? 'link still uses' : 'links still use'} “${kind.fromLabel}”. Take those off first.`,
    );
  }
  ctx.db.prepare('DELETE FROM contact_link_kinds WHERE id = ?').run(id);
}

/** Everyone linked to a person, with what each is to them. */
export function contactLinks(ctx: Ctx, contactId: string): ContactLink[] {
  getContact(ctx, contactId);
  return (
    ctx.db
      .prepare(
        `SELECT l.id, l.label, c.id AS contactId, c.archived_at IS NOT NULL AS archived,
           coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
             c.email, c.phone, 'No name') AS name
         FROM (
           SELECT l.id, k.to_label AS label, l.to_id AS other, k.position AS p
             FROM contact_links l JOIN contact_link_kinds k ON k.id = l.kind_id WHERE l.from_id = @id
           UNION ALL
           SELECT l.id, k.from_label, l.from_id, k.position
             FROM contact_links l JOIN contact_link_kinds k ON k.id = l.kind_id WHERE l.to_id = @id
         ) l JOIN contacts c ON c.id = l.other
         ORDER BY l.p, l.label, name, l.id`,
      )
      .all({ id: contactId }) as (Omit<ContactLink, 'archived'> & { archived: number })[]
  ).map((r) => ({ ...r, archived: r.archived === 1 }));
}

interface Side {
  contactId: string;
  otherId: string;
  label: string;
}
/** Both people's history says it, each in their own words. */
function log(ctx: Ctx, sides: Side[], added: boolean): void {
  for (const s of sides) {
    const blank = { id: s.contactId, custom: {}, [`link:${s.label}`]: null };
    const full = { ...blank, [`link:${s.label}`]: s.otherId };
    logChanges(ctx, 'contact', added ? blank : full, added ? full : blank, [
      `link:${s.label}`,
    ] as never[]);
  }
}

const linkSchema = z
  .object({
    contactId: z.string().min(1),
    /** The other person, and what they are to this one: a kind, read from its first name or not. */
    otherId: z.string().min(1),
    kindId: z.string().min(1),
    /** True when the other person is the kind's first side ("Parent" rather than "Child"). */
    otherIsFrom: z.boolean(),
  })
  .strict();

export function linkContacts(ctx: Ctx, input: z.input<typeof linkSchema>): ContactLink[] {
  const v = parseInput(linkSchema, input, 'link');
  const kind = listLinkKinds(ctx).find((k) => k.id === v.kindId);
  if (kind === undefined) throw notFound('Kind of link', v.kindId);
  getContact(ctx, v.contactId);
  const other = getContact(ctx, v.otherId);
  if (v.contactId === v.otherId) {
    throw new SamError('VALIDATION', 'Choose someone else: a person can’t be linked to themselves');
  }
  const [from, to] = v.otherIsFrom ? [v.otherId, v.contactId] : [v.contactId, v.otherId];
  // The same two people the other way round would read as a parent of their own parent.
  const there = ctx.db
    .prepare(
      `SELECT 1 FROM contact_links
       WHERE kind_id = @kind AND ((from_id = @from AND to_id = @to) OR (from_id = @to AND to_id = @from))`,
    )
    .get({ kind: kind.id, from, to });
  if (there !== undefined) {
    const name = ctx.db.prepare(NAMES.contact).pluck().get(other.id) as string | null;
    throw new SamError('CONFLICT', `They are already linked to ${name ?? 'this person'} this way`);
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO contact_links (id, kind_id, from_id, to_id, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(ctx.newId(), kind.id, from, to, timestamp(ctx));
    log(
      ctx,
      [
        { contactId: from, otherId: to, label: kind.toLabel },
        { contactId: to, otherId: from, label: kind.fromLabel },
      ],
      true,
    );
  })();
  return contactLinks(ctx, v.contactId);
}

/** Takes a link off, from the page of either person. */
export function unlinkContacts(ctx: Ctx, contactId: string, linkId: string): ContactLink[] {
  const row = ctx.db
    .prepare(
      `SELECT l.from_id, l.to_id, k.from_label, k.to_label FROM contact_links l
       JOIN contact_link_kinds k ON k.id = l.kind_id
       WHERE l.id = @linkId AND @contactId IN (l.from_id, l.to_id)`,
    )
    .get({ linkId, contactId }) as
    { from_id: string; to_id: string; from_label: string; to_label: string } | undefined;
  if (row === undefined) throw notFound('Link', linkId);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM contact_links WHERE id = ?').run(linkId);
    log(
      ctx,
      [
        { contactId: row.from_id, otherId: row.to_id, label: row.to_label },
        { contactId: row.to_id, otherId: row.from_id, label: row.from_label },
      ],
      false,
    );
  })();
  return contactLinks(ctx, contactId);
}

/** Moves a duplicate's links onto the person kept. One between the two goes with the duplicate. */
export function moveLinks(ctx: Ctx, fromId: string, toId: string): void {
  for (const [side, far] of [
    ['from_id', 'to_id'],
    ['to_id', 'from_id'],
  ] as const) {
    ctx.db
      .prepare(
        `UPDATE contact_links SET ${side} = @to WHERE ${side} = @from AND ${far} <> @to
           AND NOT EXISTS (SELECT 1 FROM contact_links x WHERE x.kind_id = contact_links.kind_id
             AND ((x.from_id = @to AND x.to_id = contact_links.${far})
               OR (x.to_id = @to AND x.from_id = contact_links.${far})))`,
      )
      .run({ from: fromId, to: toId });
  }
}
