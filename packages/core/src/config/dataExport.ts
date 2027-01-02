import { createHash } from 'node:crypto';
import { access, constants, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields, type ObjectType } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { csvPlainCell } from '../util/csv.js';
import {
  describeSchedule,
  nextRun,
  SCHEDULE_EVERY,
  type ScheduleTrigger,
} from '../workflows/schedule.js';
import type { Workspace } from './workspace.js';

/**
 * Chosen records as CSV files in a folder the owner picks, for a data warehouse or another
 * program that reads such files. Off until the owner turns it on. The files are not encrypted.
 *
 * The folder may be on another drive or kept in sync by a cloud service, where a read can wait
 * for the network, so everything here goes through fs/promises.
 */
type Column = [name: string, sql: string, about: string];
interface Kind {
  label: string;
  from: string;
  columns: Column[];
  custom?: ObjectType;
}

const cents = (sql: string) => `printf('%.2f', ${sql} / 100.0)`;
const id: Column = ['id', 't.id', 'Never changes. Other files point to it.'];
const added: Column[] = [
  ['created_at', 't.created_at', 'When it was added, in UTC'],
  ['updated_at', 't.updated_at', 'When it last changed, in UTC'],
];
const archived: Column = ['archived_at', 't.archived_at', 'When it was archived; empty if not'];
const owner: Column = [
  'owner',
  '(SELECT u.name FROM users u WHERE u.id = t.owner_id)',
  'Who on the team looks after it',
];
const contact: Column = ['contact_id', 't.contact_id', 'The person, in contacts.csv'];
const company: Column = ['company_id', 't.company_id', 'The company, in companies.csv'];
const deal: Column = ['deal_id', 't.deal_id', 'The deal, in deals.csv'];
const currency: Column = ['currency', 't.currency', 'Three letters, such as GBP'];

const KINDS = {
  contacts: {
    label: 'Contacts',
    from: 'contacts t',
    custom: 'contact',
    columns: [
      id,
      ['email', 't.email', 'Main email address'],
      ['first_name', 't.first_name', ''],
      ['last_name', 't.last_name', ''],
      ['phone', 't.phone', 'With its country, such as +44'],
      company,
      ['stage', 't.lifecycle_stage', 'How far along they are, such as lead or customer'],
      ['source', 't.source', 'Where they came from'],
      ['country', 't.country', ''],
      ['region', 't.region', ''],
      ['postcode', 't.postcode', ''],
      ['labels', 't.labels', 'A list in square brackets'],
      owner,
      ...added,
      archived,
    ],
  },
  companies: {
    label: 'Companies',
    from: 'companies t',
    custom: 'company',
    columns: [
      id,
      ['name', 't.name', ''],
      ['website', 't.domain', ''],
      ['industry', 't.industry', ''],
      ['employees', 't.employees', 'How many people work there'],
      ['country', 't.country', ''],
      ['region', 't.region', ''],
      ['postcode', 't.postcode', ''],
      ['labels', 't.labels', 'A list in square brackets'],
      owner,
      ...added,
      archived,
    ],
  },
  deals: {
    label: 'Deals',
    from: 'deals t JOIN pipelines p ON p.id = t.pipeline_id JOIN pipeline_stages s ON s.id = t.stage_id',
    custom: 'deal',
    columns: [
      id,
      ['name', 't.name', ''],
      ['pipeline', 'p.name', ''],
      ['stage', 's.name', ''],
      ['outcome', 's.outcome', 'open, won or lost'],
      ['amount', cents('t.amount_cents'), 'With two decimals'],
      currency,
      contact,
      company,
      ['close_date', 't.close_date', 'When it is expected to close, or closed'],
      ['closed_at', 't.closed_at', 'When it was won or lost, in UTC'],
      ['reason', 't.reason', 'Why it was won or lost'],
      owner,
      ...added,
      archived,
    ],
  },
  tasks: {
    label: 'Tasks',
    from: 'tasks t',
    custom: 'task',
    columns: [
      id,
      ['title', 't.title', ''],
      ['status', 't.status', 'open or done'],
      ['priority', 't.priority', 'low, normal or high'],
      ['due_at', 't.due_at', 'In UTC'],
      ['completed_at', 't.completed_at', 'In UTC'],
      contact,
      company,
      deal,
      owner,
      ...added,
    ],
  },
  tickets: {
    label: 'Support tickets',
    from: 'tickets t',
    custom: 'ticket',
    columns: [
      id,
      ['number', 't.number', 'The number customers see'],
      ['subject', 't.subject', ''],
      ['status', 't.status', 'new, open, pending, solved or closed'],
      ['priority', 't.priority', 'low, normal, high or urgent'],
      ['channel', 't.channel', 'How it came in'],
      ['assignee', 't.assignee', 'Who handles it'],
      contact,
      company,
      ['first_responded_at', 't.first_responded_at', 'When it was first answered, in UTC'],
      ['solved_at', 't.solved_at', 'In UTC'],
      ...added,
    ],
  },
  invoices: {
    label: 'Invoices',
    from: 'invoices t',
    custom: 'invoice',
    columns: [
      id,
      ['number', 't.number', ''],
      ['status', 't.status', 'draft, open, paid or void'],
      contact,
      company,
      deal,
      currency,
      ['subtotal', cents('t.subtotal_cents'), 'Before discount and tax'],
      ['discount', cents('t.discount_cents'), ''],
      ['tax', cents('t.tax_cents'), ''],
      ['total', cents('t.total_cents'), ''],
      ['paid', cents('t.paid_cents'), 'What was paid so far'],
      ['issue_date', 't.issue_date', ''],
      ['due_date', 't.due_date', ''],
      ['paid_at', 't.paid_at', 'When it was paid in full, in UTC'],
      ...added,
    ],
  },
  payments: {
    label: 'Payments',
    from: 'payments t JOIN invoices i ON i.id = t.invoice_id',
    columns: [
      id,
      ['invoice_id', 't.invoice_id', 'The invoice, in invoices.csv'],
      ['amount', cents('t.amount_cents'), 'What was paid, before anything given back'],
      [
        'refunded',
        cents(
          "(SELECT coalesce(sum(r.amount_cents), 0) FROM refunds r WHERE r.payment_id = t.id AND r.status = 'done')",
        ),
        'What was given back of it',
      ],
      ['currency', 'i.currency', 'Three letters, such as GBP'],
      ['method', 't.method', 'How it was paid'],
      ['paid_at', 't.paid_at', 'In UTC'],
      ['created_at', 't.created_at', 'When it was added, in UTC'],
    ],
  },
  products: {
    label: 'Products',
    from: 'products t',
    columns: [
      id,
      ['name', 't.name', ''],
      ['code', 't.sku', ''],
      ['price', cents('t.unit_price_cents'), 'Before tax, with two decimals'],
      currency,
      ['tax_percent', "printf('%.2f', t.tax_rate_bp / 100.0)", ''],
      ['active', "CASE t.active WHEN 1 THEN 'true' ELSE 'false' END", 'true or false'],
      ...added,
    ],
  },
} satisfies Record<string, Kind>;
export type DataExportKind = keyof typeof KINDS;
const kindKeys = Object.keys(KINDS) as [DataExportKind, ...DataExportKind[]];

const KEY = 'data_export';
const FOLDER = 'SAM data';
const ABOUT = 'about-these-files.txt';
const HOUR_MS = 3_600_000;

const inputSchema = z
  .object({
    // As it is: the name of a drive may end with a space.
    folder: z.string().min(1, 'choose a folder').max(1000),
    kinds: z
      .array(z.enum(kindKeys))
      .min(1, 'choose at least one kind of record')
      .transform((k) => kindKeys.filter((x) => k.includes(x))),
    /** All records each time, or only what changed since the last time. */
    mode: z.enum(['whole', 'changes']),
    every: z.enum(SCHEDULE_EVERY),
    weekday: z.number().int().min(0).max(6).default(1),
    dayOfMonth: z.number().int().min(1).max(28).default(1),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time like 06:00')
      .default('06:00'),
  })
  .strict();
export type DataExportInput = z.input<typeof inputSchema>;

interface Stored extends z.output<typeof inputSchema> {
  /** From when the schedule counts: when it was set, or last tried. */
  since: string;
  lastGoodAt: string | null;
  lastError: string | null;
  /** What the last good one wrote, in words. */
  lastWrote: string | null;
}

export interface DataExportStatus {
  kinds: { key: DataExportKind; label: string }[];
  /** Null while it is off. */
  settings: (Stored & { nextAt: string; schedule: string; into: string }) | null;
}

function stored(ctx: Ctx): Stored | null {
  const v = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY);
  return v === undefined ? null : (JSON.parse(v as string) as Stored);
}
const store = (ctx: Ctx, value: Stored) =>
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(value));

const trigger = (s: Stored): ScheduleTrigger => ({
  ...{ type: 'schedule', segmentId: '-', every: s.every, at: s.at },
  ...{ weekday: s.weekday, dayOfMonth: s.dayOfMonth },
});

/** The next time by the schedule; after a problem, an hour later at the latest. */
function nextAt(ctx: Ctx, s: Stored): string {
  const since = new Date(s.since);
  const next = nextRun(trigger(s), since, getSettings(ctx)?.timezone).getTime();
  return new Date(
    s.lastError === null ? next : Math.min(next, since.getTime() + HOUR_MS),
  ).toISOString();
}

export function dataExportStatus(ctx: Ctx): DataExportStatus {
  const s = stored(ctx);
  return {
    kinds: kindKeys.map((key) => ({ key, label: KINDS[key].label })),
    settings:
      s === null
        ? null
        : {
            ...s,
            nextAt: nextAt(ctx, s),
            schedule: describeSchedule(trigger(s)),
            into: join(s.folder, FOLDER),
          },
  };
}

export const dataExportDue = (ctx: Ctx): boolean => {
  const s = stored(ctx);
  return s !== null && nextAt(ctx, s) <= timestamp(ctx);
};

/** The folder, when SAM can save in it; otherwise what is wrong with it. */
export async function checkFolder(folder: string, workspace: Workspace): Promise<void> {
  if (!isAbsolute(folder)) {
    throw new SamError('VALIDATION', 'Give the whole address of the folder, starting with /');
  }
  const real = await realpath(folder).catch(() => null);
  if (real === null || !(await stat(real)).isDirectory()) {
    throw new SamError(
      'VALIDATION',
      `SAM can't find the folder ${folder}. Is the drive plugged in?`,
    );
  }
  const inside = relative(await realpath(workspace.root), real);
  if (inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))) {
    throw new SamError('VALIDATION', "Choose a folder outside SAM's own folder");
  }
  await access(real, constants.W_OK).catch((cause: unknown) => {
    throw new SamError('VALIDATION', `SAM is not allowed to save in ${folder}`, { cause });
  });
}

/** Turns the export on or changes it; null turns it off. Files already written stay there. */
export async function saveDataExport(
  ctx: Ctx,
  workspace: Workspace,
  input: DataExportInput | null,
): Promise<DataExportStatus> {
  if (input === null) {
    ctx.db.transaction(() => {
      ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
      ctx.db.prepare('DELETE FROM export_seen').run();
      audit(ctx, { action: 'data_export.off', summary: 'Turned off the export of data to files' });
    })();
    return dataExportStatus(ctx);
  }
  const v = parseInput(inputSchema, input, 'export');
  await checkFolder(v.folder, workspace);
  const old = stored(ctx);
  // Another folder starts with everything, or its first files would only hold changes.
  const anew = old?.folder !== v.folder || old.mode !== v.mode;
  ctx.db.transaction(() => {
    if (anew) ctx.db.prepare('DELETE FROM export_seen').run();
    else {
      ctx.db
        .prepare('DELETE FROM export_seen WHERE kind NOT IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(v.kinds));
    }
    store(ctx, {
      ...{ lastGoodAt: null, lastWrote: null, ...(anew ? {} : old) },
      ...v,
      ...{ since: timestamp(ctx), lastError: null },
    });
    audit(ctx, {
      action: 'data_export.on',
      summary: `Set the export of data to files in ${v.folder}: ${v.kinds.map((k) => KINDS[k].label.toLowerCase()).join(', ')}`,
      details: { ...v },
    });
  })();
  return dataExportStatus(ctx);
}

const columnName = (key: string) => `custom_${key}`;
function columnsOf(ctx: Ctx, kind: DataExportKind): { name: string; about: string }[] {
  const k: Kind = KINDS[kind];
  return [
    ...k.columns.map(([name, , about]) => ({ name, about })),
    ...(k.custom === undefined ? [] : listCustomFields(ctx, k.custom)).map((f) => ({
      ...{ name: columnName(f.key), about: `Your own field “${f.label}”` },
    })),
  ];
}

/**
 * Text that a spreadsheet would run as a formula gets a ' in front, as somebody may open the
 * file in one. Numbers and phone numbers start with + or - too, and stay as they are.
 */
function cell(v: unknown): string {
  const s = v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  const formula = /^[=+\-@\t\r]/.test(s) && !/^[+-][\d\s().-]*$/.test(s);
  return csvPlainCell(formula ? `'${s}` : s);
}

function rowsOf(ctx: Ctx, kind: DataExportKind): { id: string; line: string }[] {
  const k: Kind = KINDS[kind];
  const fields = k.custom === undefined ? [] : listCustomFields(ctx, k.custom);
  const select = k.columns.map(([, sql], i) => `${sql} AS c${String(i)}`).join(', ');
  const rows = ctx.db
    .prepare(
      `SELECT ${select}${k.custom === undefined ? '' : ', t.custom AS custom'} FROM ${k.from} ORDER BY t.id`,
    )
    .all() as Record<string, unknown>[];
  return rows.map((r) => {
    const own = k.custom === undefined ? {} : (JSON.parse(r.custom as string) as Record<string, unknown>); // prettier-ignore
    const values = [...k.columns.map((_, i) => r[`c${String(i)}`]), ...fields.map((f) => own[f.key])]; // prettier-ignore
    return { id: String(r.c0), line: values.map(cell).join(',') };
  });
}

const hashOf = (line: string) => createHash('sha256').update(line).digest('base64url');
const csv = (lines: string[]) => lines.map((l) => `${l}\r\n`).join('');

function aboutText(ctx: Ctx, s: Stored, at: string): string {
  return [
    `Data from SAM, written ${at} (UTC).`,
    '',
    s.mode === 'whole'
      ? 'Each file holds all records of its kind, archived ones too, and takes the place of the one before it.'
      : 'Each folder holds what is new or changed since the folder before it, by its name. The first one holds everything. deleted.csv lists records that are gone.',
    'The files are CSV in UTF-8 with commas, and the first line names the columns. An empty cell means that SAM knows nothing there.',
    "Money has two decimals and stands next to its currency. Text that a spreadsheet would take for a formula starts with one extra mark: '",
    'These files are not encrypted: everyone who can open this folder can read them.',
    ...s.kinds.flatMap((k) => [
      '',
      `${k}.csv (${KINDS[k].label})`,
      ...columnsOf(ctx, k).map((c) => `  ${c.name}${c.about === '' ? '' : `: ${c.about}`}`),
    ]),
    '',
  ].join('\n');
}

/** Every kind of record as one table, for the yearly copy (openCopy.ts). */
export const recordTables = (ctx: Ctx): { file: string; label: string; csv: string }[] =>
  kindKeys.map((kind) => ({
    file: `${kind}.csv`,
    label: KINDS[kind].label,
    csv: csv([columnsOf(ctx, kind).map((c) => c.name).join(','), ...rowsOf(ctx, kind).map((r) => r.line)]),
  })); // prettier-ignore

const busy = new WeakSet();

/** Writes the files now. Whatever goes wrong is kept, shown and tried again. */
export async function exportDataNow(ctx: Ctx, workspace: Workspace): Promise<DataExportStatus> {
  const s = stored(ctx);
  if (s === null) throw new SamError('CONFLICT', 'The export is off. Choose a folder first.');
  if (busy.has(ctx.db)) throw new SamError('CONFLICT', 'SAM is writing the files right now');
  busy.add(ctx.db);
  const at = timestamp(ctx);
  // The settings may have changed while the files were being written.
  const done = (more: Partial<Stored>) => {
    const now = stored(ctx);
    if (now !== null) store(ctx, { ...now, since: at, ...more });
  };
  try {
    await checkFolder(s.folder, workspace);
    const wrote = await write(ctx, s, at);
    done({ lastGoodAt: at, lastError: null, lastWrote: wrote });
    audit(ctx, { action: 'data_export.wrote', summary: `Exported data to files: ${wrote}` });
  } catch (error) {
    const known = error instanceof SamError;
    const message = known
      ? error.message
      : 'SAM could not write the files. Is there room on the drive, and is it still plugged in?';
    done({ lastError: message });
    throw known ? error : new SamError('CONFLICT', message, { cause: error });
  } finally {
    busy.delete(ctx.db);
  }
  return dataExportStatus(ctx);
}

async function write(ctx: Ctx, s: Stored, at: string): Promise<string> {
  const into = join(s.folder, FOLDER);
  const files = new Map<string, string>();
  const counts: string[] = [];
  const head = (kind: DataExportKind) => columnsOf(ctx, kind).map((c) => c.name).join(','); // prettier-ignore
  const seen = new Map<DataExportKind, Map<string, string>>();
  const gone: { kind: DataExportKind; id: string }[] = [];
  // One moment for all files, so an invoice never points to a person who is not in them.
  // shortcut: all in memory at once; write in pieces if a business has millions of records.
  ctx.db.transaction(() => {
    for (const kind of s.kinds) {
      const rows = rowsOf(ctx, kind);
      if (s.mode === 'whole') {
        files.set(`${kind}.csv`, csv([head(kind), ...rows.map((r) => r.line)]));
        counts.push(`${KINDS[kind].label}: ${String(rows.length)}`);
        continue;
      }
      const before = new Map(
        ctx.db
          .prepare('SELECT record_id, hash FROM export_seen WHERE kind = ?')
          .raw()
          .all(kind) as [string, string][],
      );
      const now = new Map(rows.map((r) => [r.id, hashOf(r.line)]));
      const changed = rows.filter((r) => before.get(r.id) !== now.get(r.id));
      if (changed.length > 0) {
        files.set(`${kind}.csv`, csv([head(kind), ...changed.map((r) => r.line)]));
        counts.push(`${KINDS[kind].label}: ${String(changed.length)}`);
      }
      for (const old of before.keys()) if (!now.has(old)) gone.push({ kind, id: old });
      seen.set(kind, now);
    }
  })();
  if (gone.length > 0) {
    files.set('deleted.csv', csv(['kind,id', ...gone.map((g) => `${g.kind},${g.id}`)]));
    counts.push(`Deleted: ${String(gone.length)}`);
  }
  if (files.size === 0) return 'nothing had changed';
  await mkdir(into, { recursive: true });
  /** Under another name first, so a program never reads half a file. */
  const put = async (folder: string, name: string, text: string) => {
    const half = join(folder, `${name}.partial`);
    await writeFile(half, text);
    await rename(half, join(folder, name));
  };
  await put(into, ABOUT, aboutText(ctx, s, at));
  if (s.mode === 'whole') {
    for (const [name, text] of files) await put(into, name, text);
    return counts.join(', ');
  }
  const folder = join(into, at.slice(0, 19).replaceAll(':', '-') + 'Z');
  const half = `${folder}.partial`;
  await rm(half, { recursive: true, force: true });
  await mkdir(half);
  for (const [name, text] of files) await writeFile(join(half, name), text);
  await rename(half, folder);
  ctx.db.transaction(() => {
    // Turned off, or set to start anew, in the meantime: then this counts for nothing.
    const now = stored(ctx);
    if (now?.folder !== s.folder || now.mode !== s.mode) return;
    for (const [kind, rows] of seen) {
      ctx.db.prepare('DELETE FROM export_seen WHERE kind = ?').run(kind);
      const add = ctx.db.prepare(
        'INSERT INTO export_seen (kind, record_id, hash) VALUES (?, ?, ?)',
      );
      for (const [record, hash] of rows) add.run(kind, record, hash);
    }
  })();
  return counts.join(', ');
}
