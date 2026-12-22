import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { businessDays } from '../crm/filters.js';
import { BY, fieldReader } from '../crm/history.js';
import type { Period } from './period.js';

/**
 * Reports on how one detail changed over time, worked out from the field history: how many
 * records had each value at the end of each month, how long they stay in each, and who changes
 * it. What a record held at a past moment is what the next change after it says it was before;
 * with no later change, it is what it holds now.
 */
export const HISTORY_SHOWS = ['month_ends', 'time_in', 'who'] as const;
export const historySchema = z
  .object({
    field: z.string().min(1).max(80),
    show: z.enum(HISTORY_SHOWS),
    /** Only this value, as people read it ("Customer"): one line over the months. */
    value: z.string().min(1).max(200).optional(),
  })
  .strict();
export type HistoryWanted = z.output<typeof historySchema>;

const RECORDS = {
  contacts: {
    type: 'contact',
    fields: {
      lifecycleStage: 'lifecycle_stage',
      ownerId: 'owner_id',
      source: 'source',
      country: 'country',
      region: 'region',
    },
  },
  deals: {
    type: 'deal',
    fields: { stageId: 'stage_id', ownerId: 'owner_id', competitor: 'competitor' },
  },
} as const;
export type HistoryObject = keyof typeof RECORDS;

export const hasHistory = (object: string): object is HistoryObject => object in RECORDS;

/** The details a report can follow: ones with a handful of values, own fields included. */
export function historyReportFields(
  ctx: Ctx,
): Record<HistoryObject, { field: string; label: string }[]> {
  const of = (object: HistoryObject) => {
    const { type, fields } = RECORDS[object];
    const { label } = fieldReader(ctx, type, '');
    return [
      ...Object.keys(fields),
      ...listCustomFields(ctx, type)
        .filter((f) => f.formula === null && (f.type === 'select' || f.type === 'boolean'))
        .map((f) => `custom.${f.key}`),
    ].map((field) => ({ field, label: label(field) }));
  };
  return { contacts: of('contacts'), deals: of('deals') };
}

interface Life {
  id: string;
  start: string;
  /** When it was archived, or null while it is in use. */
  end: string | null;
  /** What it held, each until the moment given; the last until now. */
  held: { raw: string | null; until: string | null }[];
}

function lives(ctx: Ctx, object: HistoryObject, field: string): Life[] {
  const { type, fields } = RECORDS[object];
  const column = (fields as Record<string, string>)[field];
  // A custom field's key was matched to a saved one, which is always lower_snake_case.
  const value =
    column === undefined ? `x.custom -> '$.${field.slice(7)}'` : `json_quote(x.${column})`;
  const all = ctx.db
    .prepare(
      `SELECT x.id, x.created_at AS start, x.archived_at AS end, ${value} AS now FROM ${object} x`,
    )
    .all() as { id: string; start: string; end: string | null; now: string | null }[];
  const changes = new Map<string, Life['held']>();
  for (const c of ctx.db
    .prepare(
      `SELECT record_id AS id, old_value AS raw, changed_at AS until FROM record_changes
       WHERE record_type = ? AND field = ? ORDER BY record_changes.id`,
    )
    .iterate(type, field) as Iterable<{ id: string; raw: string | null; until: string }>) {
    const list = changes.get(c.id) ?? [];
    list.push({ raw: c.raw, until: c.until });
    changes.set(c.id, list);
  }
  return all.map((r) => ({
    id: r.id,
    start: r.start,
    end: r.end,
    held: [...(changes.get(r.id) ?? []), { raw: r.now, until: null }],
  }));
}

/** The months a period touches, each with the moment it ends where the business is. */
function monthEnds(ctx: Ctx, period: Period, first: string): { month: string; end: string }[] {
  // Just after now, so what happened this very moment counts.
  const now = new Date(ctx.now().getTime() + 1).toISOString();
  const start = period.start > first ? period.start : first;
  const last = new Date(Date.parse(period.end) - 1).toISOString().slice(0, 7);
  const out: { month: string; end: string }[] = [];
  for (let m = start.slice(0, 7); m <= last;) {
    const [y = 0, n = 1] = m.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, n, 0)).toISOString().slice(0, 10);
    const [from, end] = businessDays(ctx, `${m}-01`, lastDay);
    if (from > now) break;
    out.push({ month: m, end: end < now ? end : now });
    m = new Date(Date.UTC(y, n, 1)).toISOString().slice(0, 7);
  }
  return out.slice(-MAX_MONTHS);
}
const MAX_MONTHS = 60;
/** More values than this are added up as "Everything else". */
const MAX_VALUES = 10;

export interface HistoryRows {
  title: string;
  unit: 'count' | 'days';
  groupBy: string;
  rows: { key: string; value: number }[];
  total: number;
  chart: 'line' | 'table' | 'bar';
}

export function historyRows(
  ctx: Ctx,
  object: HistoryObject,
  wanted: HistoryWanted,
  period: Period,
): HistoryRows {
  const { field, show } = wanted;
  const known = historyReportFields(ctx)[object].find((f) => f.field === field);
  if (known === undefined) {
    throw new SamError('VALIDATION', `Invalid report: SAM can’t follow “${field}” over time`);
  }
  const { type } = RECORDS[object];
  const what = known.label.toLowerCase();
  if (show === 'who') {
    const rows = (
      ctx.db
        .prepare(
          `SELECT coalesce(u.name, r.changed_by_name) AS name, r.changed_by AS by, count(*) AS value
           FROM record_changes r LEFT JOIN users u ON u.id = r.changed_by
           WHERE r.record_type = ? AND r.field = ? AND r.changed_at >= ? AND r.changed_at < ?
           GROUP BY 1, 2 ORDER BY value DESC, name LIMIT 100`,
        )
        .all(type, field, period.start, period.end) as {
        name: string | null;
        by: string;
        value: number;
      }[]
    ).map((r) => ({ key: r.name ?? BY[r.by] ?? 'Someone', value: r.value }));
    return {
      title: `Who changed the ${what} of ${object}`,
      unit: 'count',
      groupBy: 'who',
      rows,
      total: rows.reduce((sum, r) => sum + r.value, 0),
      chart: 'bar',
    };
  }

  const reader = fieldReader(ctx, type, '');
  const names = new Map<string | null, string>();
  const nameOf = (raw: string | null): string => {
    let name = names.get(raw);
    if (name === undefined) {
      name = reader.show(field, raw) ?? 'Nothing';
      names.set(raw, name);
    }
    return name;
  };
  const matches = (name: string) =>
    wanted.value === undefined || name.toLowerCase() === wanted.value.toLowerCase();
  const all = lives(ctx, object, field);

  if (show === 'time_in') {
    // A deal stays in Won or Lost for good, so only open stages have a time.
    const closed = new Set(
      field === 'stageId'
        ? (ctx.db
            .prepare("SELECT json_quote(id) FROM pipeline_stages WHERE outcome <> 'open'")
            .pluck()
            .all() as string[])
        : [],
    );
    const now = ctx.now().toISOString();
    const until = period.end < now ? period.end : now;
    const spent = new Map<string, { ms: number; records: Set<string> }>();
    for (const r of all) {
      let from = r.start;
      const stop = r.end !== null && r.end < until ? r.end : until;
      for (const h of r.held) {
        const a = from > period.start ? from : period.start;
        const b = h.until !== null && h.until < stop ? h.until : stop;
        from = h.until ?? from;
        if (b <= a || closed.has(h.raw ?? '')) continue;
        const name = nameOf(h.raw);
        if (!matches(name)) continue;
        const s = spent.get(name) ?? { ms: 0, records: new Set<string>() };
        s.ms += Date.parse(b) - Date.parse(a);
        s.records.add(r.id);
        spent.set(name, s);
      }
    }
    const days = (ms: number, n: number) => (n === 0 ? 0 : Math.round(ms / n / 8_640_000) / 10);
    const list = [...spent.values()];
    return {
      title: `Average days ${object} spent in each ${what}`,
      unit: 'days',
      groupBy: field,
      rows: [...spent]
        .map(([key, s]) => ({ key, value: days(s.ms, s.records.size) }))
        .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key))
        .slice(0, 100),
      total: days(
        list.reduce((sum, s) => sum + s.ms, 0),
        list.reduce((sum, s) => sum + s.records.size, 0),
      ),
      chart: 'bar',
    };
  }

  const first = all.reduce((min, r) => (r.start < min ? r.start : min), ctx.now().toISOString());
  const months = monthEnds(ctx, period, first).map(({ month, end }) => {
    const counts = new Map<string, number>();
    for (const r of all) {
      if (r.start >= end || (r.end !== null && r.end < end)) continue;
      const held = r.held.find((h) => h.until === null || h.until >= end);
      const name = nameOf(held?.raw ?? null);
      if (matches(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return { month, counts };
  });
  const sums = new Map<string, number>();
  for (const m of months) for (const [k, n] of m.counts) sums.set(k, (sums.get(k) ?? 0) + n);
  const values = [...sums].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  const top = new Set(values.length > MAX_VALUES ? values.slice(0, MAX_VALUES - 1) : values);
  const one = wanted.value;
  const rows = months.flatMap(({ month, counts }) => {
    if (one !== undefined) {
      return [{ key: month, value: [...counts.values()].reduce((a, b) => a + b, 0) }];
    }
    const rest = [...counts].filter(([k]) => !top.has(k)).reduce((sum, [, n]) => sum + n, 0);
    return [
      ...[...top].map((k) => ({ key: `${month} · ${k}`, value: counts.get(k) ?? 0 })),
      ...(top.size < values.length ? [{ key: `${month} · Everything else`, value: rest }] : []),
    ];
  });
  const lastCounts = months.at(-1)?.counts;
  return {
    title:
      one === undefined
        ? `The ${what} of ${object} at the end of each month`
        : `${object === 'contacts' ? 'Contacts' : 'Deals'} with ${what} “${one}” at the end of each month`,
    unit: 'count',
    groupBy: 'month',
    rows,
    total: [...(lastCounts?.values() ?? [])].reduce((a, b) => a + b, 0),
    chart: one === undefined ? 'table' : 'line',
  };
}
