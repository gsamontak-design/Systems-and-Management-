import { z } from 'zod';
import { createTask, type Task } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { writeSteps } from '../ai/helpers.js';
import type { ChatModel } from '../ai/model.js';
import { mainWords } from '../service/searchWords.js';
import { hideWords } from '../util/hideWords.js';

/**
 * How we do things here. SAM notices tasks and visits that come back, drafts the steps from
 * what was written down each time, and the owner corrects them. A new person gets them as a
 * task with steps.
 */
const OFTEN = 3;
const DAYS = 365;

const schema = z
  .object({
    name: z.string().trim().min(2).max(100),
    steps: z.array(z.string().trim().min(2).max(300)).min(1).max(30),
  })
  .strict();
export interface OurWay {
  id: string;
  name: string;
  steps: string[];
  updatedAt: string;
}
export interface RepeatedWork {
  name: string;
  times: number;
}

interface Did {
  title: string;
  first: string | null;
  last: string | null;
  notes: string;
}

/** What was done in the last year, with its notes and steps, and no names of customers. */
function doneWork(ctx: Ctx): (Did & { key: string })[] {
  const since = new Date(ctx.now().getTime() - DAYS * 86_400_000).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT t.title, c.first_name AS first, c.last_name AS last,
         coalesce(t.details, '') || char(10) || coalesce((SELECT group_concat(title, char(10)) FROM
           (SELECT title FROM tasks WHERE parent_id = t.id ORDER BY created_at, id)), '') AS notes
       FROM tasks t LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE t.status = 'done' AND t.parent_id IS NULL AND t.completed_at > @since
         AND t.id NOT IN (SELECT task_id FROM promises WHERE task_id IS NOT NULL)
       UNION ALL
       SELECT j.title, c.first_name, c.last_name,
         coalesce(j.details, '') || char(10) || coalesce((SELECT group_concat(json_extract(value, '$.text'), char(10))
           FROM json_each(j.checks)), '') || char(10) || coalesce(j.work_done, '')
       FROM field_jobs j LEFT JOIN contacts c ON c.id = j.contact_id
       WHERE j.status = 'done' AND j.done_at > @since`,
    )
    .all({ since }) as Did[];
  return rows.flatMap((r) => {
    const clean = (t: string) =>
      hideWords(t, [r.first ?? '', r.last ?? '']).replace(/(?:\b(?:for|with|to|at|of)\s+)?\[…\](?:['’]s)?|#?\d+/gi, ' ').replace(/\s*\n\s*/g, '\n').replace(/[ \t]+/g, ' ').trim(); // prettier-ignore
    const title = clean(r.title).replace(/[\s,:–-]+$/, '');
    const key = mainWords(title).sort().join(' ');
    return key === '' ? [] : [{ ...r, title, key, notes: clean(r.notes) }];
  });
}

/** Work done three times or more that nobody has written down yet, the most often first. */
export function repeatedWork(ctx: Ctx): RepeatedWork[] {
  const known = new Set(listOurWays(ctx).map((w) => mainWords(w.name).sort().join(' ')));
  const groups = new Map<string, RepeatedWork>();
  for (const d of doneWork(ctx)) {
    const g = groups.get(d.key);
    if (g === undefined) groups.set(d.key, { name: d.title, times: 1 });
    else g.times++;
  }
  return [...groups]
    .filter(([key, g]) => g.times >= OFTEN && !known.has(key))
    .map(([, g]) => g)
    .sort((a, b) => b.times - a.times)
    .slice(0, 20);
}

/** Steps to start from: the ones written down before, put in order by the AI when it is there. */
export async function draftOurWay(
  ctx: Ctx,
  model: ChatModel | null,
  name: string,
): Promise<{ name: string; steps: string[] }> {
  const key = mainWords(name).sort().join(' ');
  const notes = doneWork(ctx)
    .filter((d) => d.key === key)
    .map((d) => d.notes)
    .filter((n) => n !== '')
    .slice(-10);
  const lines = [...new Set(notes.flatMap((n) => n.split('\n')).map((l) => l.trim()))]
    .filter((l) => l.length > 2 && l.length <= 300)
    .slice(0, 12);
  if (notes.length === 0) {
    throw new SamError(
      'CONFLICT',
      'Nobody wrote down how this was done. Write the steps yourself, or add notes next time.',
    );
  }
  return { name, steps: model === null ? lines : await writeSteps(ctx, model, name, notes, lines) };
}

export const listOurWays = (ctx: Ctx): OurWay[] =>
  (
    ctx.db
      .prepare('SELECT id, name, steps, updated_at AS updatedAt FROM our_ways ORDER BY lower(name)')
      .all() as (Omit<OurWay, 'steps'> & { steps: string })[]
  ).map((w) => ({ ...w, steps: JSON.parse(w.steps) as string[] }));

function getOurWay(ctx: Ctx, id: string): OurWay {
  const way = listOurWays(ctx).find((w) => w.id === id);
  if (way === undefined) throw notFound('Steps', id);
  return way;
}

export function saveOurWay(ctx: Ctx, input: unknown, id?: string): OurWay {
  const v = parseInput(schema, input, 'steps');
  const same = listOurWays(ctx).find((w) => w.id !== id && w.name.toLowerCase() === v.name.toLowerCase()); // prettier-ignore
  if (same !== undefined) throw new SamError('CONFLICT', `“${v.name}” is written down already`);
  if (id !== undefined) getOurWay(ctx, id);
  const wayId = id ?? ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO our_ways (id, name, steps, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, steps = excluded.steps, updated_at = excluded.updated_at`,
    )
    .run(wayId, v.name, JSON.stringify(v.steps), timestamp(ctx));
  return getOurWay(ctx, wayId);
}

export function deleteOurWay(ctx: Ctx, id: string): void {
  getOurWay(ctx, id);
  ctx.db.prepare('DELETE FROM our_ways WHERE id = ?').run(id);
}

/** Gives somebody the work, with its steps to tick off. */
export function useOurWay(ctx: Ctx, id: string, ownerId: string | null): Task {
  const way = getOurWay(ctx, id);
  return ctx.db.transaction(() => {
    const owner = ownerId === null ? {} : { ownerId };
    const task = createTask(ctx, { title: way.name, ...owner });
    for (const title of way.steps) {
      createTask(ctx, { title: title.slice(0, 200), parentId: task.id, ...owner });
    }
    return task;
  })();
}
