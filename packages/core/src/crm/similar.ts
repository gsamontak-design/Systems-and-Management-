import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from './context.js';
import { listCustomFields } from './customFields.js';
import { addToList, compileList, createHandPickedList, type Segment } from './segments.js';
import { parseInput } from './validation.js';

/**
 * Similar people: ranks contacts by how much they look like a list (or the people behind won
 * deals). Plain counting, no black box: a trait counts for as much as it is more common in the
 * list than among everyone else, and every result says which traits it matched.
 */
export interface AlikeReason {
  trait: string;
  value: string;
  /** How common the value is in the list, and among everyone else: 0 to 1. */
  share: number;
  usual: number;
}
export interface Alike {
  id: string;
  /** 0 to 100; 100 matches the list in every way that sets it apart. */
  score: number;
  reasons: AlikeReason[];
}
type Traits = Record<string, string>;

/** Ranks `others` by how much they look like the `seeds`, best first; no match, no row. */
export function rankAlike(
  seeds: readonly Traits[],
  others: readonly { id: string; traits: Traits }[],
): Alike[] {
  const keyOf = (trait: string, value: string) => `${trait}\u0000${value}`;
  const count = (people: readonly Traits[]) => {
    const n = new Map<string, number>();
    for (const p of people)
      for (const [t, v] of Object.entries(p)) n.set(keyOf(t, v), (n.get(keyOf(t, v)) ?? 0) + 1);
    return n;
  };
  const inOthers = count(others.map((o) => o.traits));
  const telling = new Map<string, AlikeReason>();
  const bestOf = new Map<string, number>();
  for (const [key, n] of count(seeds)) {
    const [trait = '', value = ''] = key.split('\u0000');
    const share = n / seeds.length;
    const usual = others.length === 0 ? 0 : (inOthers.get(key) ?? 0) / others.length;
    if (share <= usual) continue;
    telling.set(key, { trait, value, share, usual });
    bestOf.set(trait, Math.max(bestOf.get(trait) ?? 0, share - usual));
  }
  const best = [...bestOf.values()].reduce((a, b) => a + b, 0);
  const gain = (r: AlikeReason) => r.share - r.usual;
  return others
    .flatMap(({ id, traits }) => {
      const reasons = Object.entries(traits)
        .flatMap(([t, v]) => telling.get(keyOf(t, v)) ?? [])
        .sort((a, b) => gain(b) - gain(a));
      const sum = reasons.reduce((a, r) => a + gain(r), 0);
      return reasons.length === 0 ? [] : [{ id, score: Math.round((100 * sum) / best), reasons }];
    })
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

const band = (score: number) =>
  score <= 0 ? 'none yet' : score < 25 ? '1 to 24' : score < 50 ? '25 to 49' : '50 or more';

const inputSchema = z
  .object({
    /** People like those on this list; left out, people like your won customers. */
    listId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export interface SimilarPeople {
  /** How many people the comparison is based on. */
  basedOn: number;
  people: {
    contactId: string;
    name: string;
    email: string | null;
    score: number;
    reasons: string[];
  }[];
}

const WON = `EXISTS (SELECT 1 FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
  WHERE d.contact_id = c.id AND s.outcome = 'won')`;

export function similarPeople(ctx: Ctx, input: z.input<typeof inputSchema> = {}): SimilarPeople {
  const v = parseInput(inputSchema, input, 'search for similar people');
  const seed = v.listId === undefined ? { sql: WON, params: [] } : compileList(ctx, v.listId);
  const selects = listCustomFields(ctx, 'contact').filter((f) => f.type === 'select');
  const rows = ctx.db
    .prepare(
      `SELECT c.id, c.email, c.source, c.lifecycle_stage AS stage, c.custom, co.industry,
         trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS name,
         sc.score, (${seed.sql}) AS seed
       FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
         LEFT JOIN contact_scores sc ON sc.contact_id = c.id
       WHERE c.archived_at IS NULL`,
    )
    .all(...seed.params) as {
    id: string;
    email: string | null;
    source: string | null;
    stage: string;
    custom: string;
    industry: string | null;
    name: string;
    score: number | null;
    seed: number;
  }[];
  const people = rows.map((r) => {
    const custom = selects.length === 0 ? {} : (JSON.parse(r.custom) as Record<string, unknown>);
    const traits: Traits = { Stage: r.stage.replaceAll('_', ' ') };
    if (r.industry !== null) traits.Industry = r.industry;
    if (r.source !== null) traits.Source = r.source;
    if (r.score !== null) traits.Score = band(r.score);
    for (const f of selects) {
      const answer = custom[f.key];
      if (typeof answer === 'string') traits[f.label] = answer;
    }
    return { ...r, traits };
  });
  const seeds = people.filter((p) => p.seed === 1);
  if (seeds.length === 0) {
    throw new SamError(
      'VALIDATION',
      v.listId === undefined
        ? 'You have no won deals to compare with yet'
        : 'Nobody is on this list yet',
    );
  }
  const byId = new Map(people.map((p) => [p.id, p]));
  const percent = (n: number) => `${String(Math.round(n * 100))}%`;
  return {
    basedOn: seeds.length,
    people: rankAlike(
      seeds.map((p) => p.traits),
      people.filter((p) => p.seed !== 1),
    )
      .slice(0, v.limit ?? 50)
      .map((a) => {
        const p = byId.get(a.id);
        return {
          contactId: a.id,
          name: p?.name === '' || p === undefined ? (p?.email ?? 'No name') : p.name,
          email: p?.email ?? null,
          score: a.score,
          reasons: a.reasons.map(
            (r) =>
              `${r.trait}: ${r.value} (${percent(r.share)} of them, ${percent(r.usual)} of others)`,
          ),
        };
      }),
  };
}

/** Saves people as a new hand-picked list. */
export function saveAsList(ctx: Ctx, input: { name: string; contactIds: string[] }): Segment {
  return ctx.db.transaction(() => {
    const list = createHandPickedList(ctx, { name: input.name });
    addToList(ctx, { id: list.id, contactIds: input.contactIds });
    return list;
  })();
}
