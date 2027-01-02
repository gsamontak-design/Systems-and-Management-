import Database from 'better-sqlite3';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { openDatabase, type Db } from '../db/database.js';
import { listUsers, type User } from './users.js';

/**
 * Hiding records and fields. Instead of a filter in every list, report and tool (where one
 * forgotten place is a leak), someone who may not see everything gets their own connection to
 * the database, on which each table with customer data is covered by a view of the same name
 * holding only what they may see. Every query SAM has then runs on that: lists, search,
 * reports, exports, the AI and direct ids alike. A new table that points to a contact, company,
 * deal, ticket, task or project is covered by itself.
 *
 *   A record is theirs to see when its owner is them (or someone in their team). One without
 *   an owner follows what it is linked to; with no link either, it is hidden.
 *   Anything else that hangs from records shows only when every record it names shows.
 *   A link from a record they see to one they don't is blank.
 *
 * Changes are made on the ordinary connection, after `assertMayTouch` has checked every id in
 * the request. The views can't be written to, so a mistake there fails instead of leaking.
 */

/** Records with an owner: how to tell whose they are, given the list of people. */
const OWNED: Record<string, (group: { ids: string; names: string }) => string> = {
  contacts: (g) => `t.owner_id IN (${g.ids})`,
  companies: (g) => `t.owner_id IN (${g.ids})`,
  deals: (g) => `t.owner_id IN (${g.ids})`,
  tasks: (g) => `t.owner_id IN (${g.ids})`,
  projects: (g) => `t.owner_id IN (${g.ids})`,
  // Tickets keep the name of who handles them.
  tickets: (g) => `lower(t.assignee) IN (${g.names})`,
  mail_conversations: (g) => `t.assignee_id IN (${g.ids})`,
  time_entries: (g) => `t.user_id IN (${g.ids})`,
  field_jobs: (g) => `t.user_id IN (${g.ids})`,
  bookings: (g) => `t.host_id IN (${g.ids})`,
  sales_goals: (g) => `t.user_id IN (${g.ids})`,
  activity_goals: (g) => `t.user_id IN (${g.ids})`,
};
const OWNER_COLUMN: Record<string, string> = {
  tickets: 'assignee',
  mail_conversations: 'assignee_id',
  time_entries: 'user_id',
  field_jobs: 'user_id',
  bookings: 'host_id',
  sales_goals: 'user_id',
  activity_goals: 'user_id',
};

/** Shown to whoever made them, too, whatever they are linked to. */
const MADE_BY: Record<string, string> = { call_notes: 'created_by' };

/** Shown even when linked to no record at all: the business's own things. */
const SHOWN_UNLINKED = new Set(['assets', 'custom_records', 'stock_movements']);
/** Counted as a whole (what is in stock), so rows stay and only their hidden links go. */
const ROWS_STAY = new Set(['stock_movements']);

/** Tables without a link SAM can follow, with what shows. */
function special(me: string, hidden: readonly string[]): Record<string, string> {
  const known =
    'SELECT lower(email) FROM temp.contacts WHERE email IS NOT NULL UNION SELECT phone FROM temp.contacts WHERE phone IS NOT NULL UNION SELECT lower(address) FROM temp.contact_emails';
  return {
    record_changes: `(
        (t.record_type = 'contact' AND t.record_id IN (SELECT id FROM temp.seen_contacts))
        OR (t.record_type = 'company' AND t.record_id IN (SELECT id FROM temp.seen_companies))
        OR (t.record_type = 'deal' AND t.record_id IN (SELECT id FROM temp.seen_deals)))
      AND NOT (${hidden
        .flatMap((h) => {
          const [type = '', key] = h.split('.custom.');
          if (key !== undefined) {
            return [`(t.record_type = ${quote(type)} AND t.field = ${quote(`custom.${key}`)})`];
          }
          return h === 'deal.amount' ? ["t.field IN ('amountCents', 'amount')"] : [];
        })
        .concat('0')
        .join(' OR ')})`,
    custom_field_defs: `(t.object_type || '.custom.' || t.key) NOT IN (${list(
      hidden.filter((h) => h.includes('.custom.')),
    )})`,
    suppressions: `lower(t.address) IN (${known})`,
    pending_changes: `t.user_id = ${me} AND ${noDetails(hidden)}`,
    // Form entries held back, before anyone has looked at whose they are; what the AI's own
    // helpers wrote after reading every record; and the test answers.
    held_entries: '0',
    // The whole business's bank lines and books.
    bank_files: '0',
    bank_lines: '0',
    bank_layouts: '0',
    accounting_sent: '0',
    // Email sent in to be logged, before anyone has said whose it is.
    mail_held: '0',
    text_held: '0',
    // What AI assistants asked for, often for people nobody knows yet, and their visits.
    assistant_asks: '0',
    assistant_visits: '0',
    ai_agent_runs: '0',
    ai_tests: '0',
    ai_memories: '0',
    ai_drafts: '0',
    partners: '0',
    partner_docs: '0',
    night_findings: '0',
    night_reads: '0',
    morning_marks: `t.user_id = ${me}`,
    rehearsal_items: '0',
    ai_changes: '0',
    ai_unsure: '0',
    ai_receipts: '0',
    ai_receipt_seals: '0',
    outside_calls: '0',
    payee_accounts: '0',
    mail_warnings: '0',
    ai_questions: `t.user_id = ${me}`,
    sample_records: '0',
    // The business's own Google and Microsoft accounts, and what SAM wrote in its calendar.
    own_accounts: '0',
    outside_events: '0',
    own_sign_ins: `t.user_id = ${me}`,
    // What was moved in from another program.
    moves: '0',
    move_records: '0',
    addon_keys: `t.user_id = ${me}`,
    web_lookups: '0',
    // Phone numbers of the team, and what they asked.
    phone_people: `t.user_id = ${me}`,
    reach_people: `t.user_id = ${me}`,
    reach_codes: '0',
    reach_messages: '0',
    // Numbers of the whole business.
    number_alerts: '0',
    webhook_deliveries: '0',
    // Which records the last export to files held.
    export_seen: '0',
    // Postcodes of people they may not see.
    address_lookups: '0',
  };
}

/** Without the new values SAM proposes for details: they could be of a hidden field. */
const noDetails = (hidden: readonly string[]) =>
  hidden.length === 0
    ? '1'
    : `t.id NOT IN (SELECT change_id FROM main.ai_suggestions WHERE field NOT IN ('task', 'stage'))`;

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
const list = (values: string[]) => (values.length === 0 ? "''" : values.map(quote).join(', '));

/** Which table holds the business's own fields of each kind of record. */
const CUSTOM_TABLES: Record<string, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
  task: 'tasks',
  ticket: 'tickets',
  quote: 'quotes',
  invoice: 'invoices',
};

/**
 * The hidden fields, with every calculated field that is worked out from one of them (the
 * answer would give the hidden value away).
 */
function allHidden(db: Db, hidden: readonly string[]): string[] {
  const formulas = db
    .prepare(
      'SELECT object_type AS o, key AS k, formula AS f FROM custom_field_defs WHERE formula IS NOT NULL',
    )
    .all() as { o: string; k: string; f: string }[];
  const out = new Set(hidden);
  for (let before = -1; before !== out.size;) {
    before = out.size;
    for (const { o, k, f } of formulas) {
      const uses = [...f.matchAll(/\{\s*([^{}]+?)\s*\}/g)].map((m) => m[1] ?? '');
      const hit = uses.some(
        (u) =>
          out.has(`${o}.custom.${u}`) ||
          (o === 'deal' && u.startsWith('amount') && out.has('deal.amount')),
      );
      if (hit) out.add(`${o}.custom.${k}`);
    }
  }
  return [...out].sort();
}

interface Column {
  name: string;
  notnull: number;
  /** Set for ones worked out by the database. */
  hidden: number;
}
interface ForeignKey {
  from: string;
  table: string;
}

/** Who a connection is covered for. */
export type Seer = Pick<User, 'id' | 'sees' | 'team' | 'hiddenFields' | 'sealedOut'>;
/** Somebody who sees everything; with sealed clients taken out, what an AI sees. */
export const EVERYTHING: Seer = { id: '', sees: 'all', team: null, hiddenFields: [] };

/** Tables where a sealed client shows as words, not as a link. */
const WORDS_IN: Record<string, string> = {
  audit_log: "t.summary || ' ' || t.details || ' ' || coalesce(t.object_id, '')",
  pending_changes: "t.summary || ' ' || t.args",
  ai_questions: "t.question || ' ' || t.answer || ' ' || t.changes || ' ' || t.work",
  suppressions: 't.address',
  record_changes: 't.record_id',
};

/**
 * Makes temp.shut_<table> for the sealed clients and everything that hangs from them, directly
 * or not. Returns, for each table, what a row must pass to show.
 */
function shutOut(
  db: Db,
  sealedOut: readonly string[],
  tables: ReadonlySet<string>,
  links: ReadonlyMap<string, ForeignKey[]>,
): Map<string, string> {
  const rules = new Map<string, string>();
  if (sealedOut.length === 0) return rules;
  const own = (kind: string) =>
    `SELECT ${kind}_id FROM main.sealed_clients WHERE ${kind}_id IS NOT NULL AND id IN (${list([...sealedOut])})`;
  const roots: Record<string, string> = {
    contacts: own('contact'),
    companies: own('company'),
    projects: own('project'),
  };
  const shut = new Set(Object.keys(roots));
  for (let before = -1; before !== shut.size;) {
    before = shut.size;
    for (const [t, keys] of links) {
      if (t !== 'sealed_clients' && !ROWS_STAY.has(t) && keys.some((k) => shut.has(k.table))) {
        shut.add(t);
      }
    }
  }
  const made = new Set<string>();
  const make = (table: string): void => {
    if (made.has(table)) return;
    made.add(table);
    const refs = (links.get(table) ?? []).filter((k) => shut.has(k.table) && k.table !== table);
    for (const k of refs) make(k.table);
    const where = [
      ...(roots[table] === undefined ? [] : [`t.id IN (${roots[table]})`]),
      ...refs.map((k) => `t.${k.from} IN (SELECT id FROM temp.shut_${k.table})`),
    ];
    const columns = db.pragma(`main.table_xinfo(${table})`) as Column[];
    const id = columns.some((c) => c.name === 'id') ? 't.id' : 't.rowid';
    db.exec(
      `CREATE TEMP VIEW shut_${table} AS SELECT t.rowid AS row, ${id} AS id FROM main.${table} t WHERE ${where.join(' OR ')}`,
    );
    rules.set(table, `t.rowid NOT IN (SELECT row FROM temp.shut_${table})`);
  };
  for (const table of shut) make(table);
  // Their ids, names and addresses, for logs that only hold words.
  db.exec(`CREATE TEMP TABLE shut_words AS SELECT lower(w) AS w FROM (
      SELECT id AS w FROM temp.shut_contacts UNION SELECT id FROM temp.shut_companies
      UNION SELECT id FROM temp.shut_projects UNION SELECT id FROM temp.shut_deals
      UNION SELECT id FROM temp.shut_tickets UNION SELECT id FROM temp.shut_invoices
      UNION SELECT email FROM main.contacts WHERE id IN (SELECT id FROM temp.shut_contacts)
      UNION SELECT phone FROM main.contacts WHERE id IN (SELECT id FROM temp.shut_contacts)
      UNION SELECT trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')) FROM main.contacts WHERE id IN (SELECT id FROM temp.shut_contacts)
      UNION SELECT name FROM main.companies WHERE id IN (SELECT id FROM temp.shut_companies)
      UNION SELECT name FROM main.projects WHERE id IN (SELECT id FROM temp.shut_projects)
    ) WHERE length(w) >= 3`);
  for (const [table, words] of Object.entries(WORDS_IN)) {
    if (!tables.has(table)) continue;
    const rule = `NOT EXISTS (SELECT 1 FROM temp.shut_words s WHERE instr(lower(${words}), s.w) > 0)`;
    rules.set(table, [rules.get(table), rule].filter(Boolean).join(' AND '));
  }
  // The list of what is sealed gives the names away.
  rules.set('sealed_clients', `t.id NOT IN (${list([...sealedOut])})`);
  return rules;
}

/** Covers the tables of an open connection with what `user` may see. */
function cover(db: Db, user: Seer): void {
  const people = listUsers({ db } as Ctx).filter(
    (u) => u.id === user.id || (user.sees === 'team' && user.team !== null && u.team === user.team),
  );
  const group = {
    ids: list(people.map((u) => u.id)),
    names: list(people.map((u) => u.name.toLowerCase())),
  };
  const everything = user.sees === 'all';
  const hidden = allHidden(db, user.hiddenFields);
  const customKeys = (type: string) =>
    hidden.flatMap((h) => (h.startsWith(`${type}.custom.`) ? [h.slice(type.length + 8)] : []));

  const tables = new Set(
    db
      .prepare(
        `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
           AND name NOT GLOB '*_fts*' AND sql NOT LIKE 'CREATE VIRTUAL%'`,
      )
      .pluck()
      .all() as string[],
  );
  const links = new Map(
    [...tables].map((t) => [t, db.pragma(`main.foreign_key_list(${t})`) as ForeignKey[]]),
  );
  const all = special(quote(user.id), hidden);
  const shut = shutOut(db, user.sealedOut ?? [], tables, links);
  const open = (table: string, where: string) =>
    shut.has(table) ? `(${where}) AND ${shut.get(table) ?? ''}` : where;
  const rules: Record<string, string> = everything
    ? {
        record_changes: all.record_changes ?? '0',
        custom_field_defs: all.custom_field_defs ?? '0',
        pending_changes: noDetails(hidden),
      }
    : all;

  // Which tables hang, directly or not, from records with an owner.
  const covered = new Set(Object.keys(OWNED).filter((t) => tables.has(t)));
  for (let before = -1; before !== covered.size;) {
    before = covered.size;
    for (const [t, keys] of links) if (keys.some((k) => covered.has(k.table))) covered.add(t);
  }

  const done = new Set<string>();
  const busy = new Set<string>();
  /** Makes temp.seen_<table>: the row numbers and ids of what shows. */
  const seen = (table: string): void => {
    if (done.has(table)) return;
    busy.add(table);
    const columns = db.pragma(`main.table_xinfo(${table})`) as Column[];
    const refs = (links.get(table) ?? []).filter((k) => covered.has(k.table) && k.table !== table);
    for (const k of refs) {
      if (busy.has(k.table)) {
        throw new SamError('DB_OPEN_FAILED', `${table} and ${k.table} point to each other`);
      }
      seen(k.table);
    }
    const linked = refs.map(
      (k) => `(t.${k.from} IS NULL OR t.${k.from} IN (SELECT id FROM temp.seen_${k.table}))`,
    );
    const any = refs.map((k) => `t.${k.from} IS NOT NULL`);
    const hangs =
      refs.length === 0
        ? '0'
        : `(${[...linked, SHOWN_UNLINKED.has(table) ? '1' : `(${any.join(' OR ')})`].join(' AND ')})`;
    const owned = OWNED[table];
    let where: string;
    if (everything || ROWS_STAY.has(table)) where = '1';
    else if (table === 'events') {
      // News for the person themselves (a mention, a reminder) needs no record.
      const me = quote(user.id);
      const forMe = `(json_extract(t.properties, '$.userId') = ${me}
        OR json_extract(t.properties, '$.requestedBy') = ${me}
        OR EXISTS (SELECT 1 FROM json_each(t.properties, '$.userIds') WHERE value = ${me}))`;
      where = `${linked.join(' AND ')} AND (${any.join(' OR ')} OR ${forMe})`;
    } else if (MADE_BY[table] !== undefined) {
      where = `(t.${MADE_BY[table]} = ${quote(user.id)} OR ${hangs})`;
    } else if (owned === undefined) where = hangs;
    else {
      where = `(${owned(group)} OR (t.${OWNER_COLUMN[table] ?? 'owner_id'} IS NULL AND ${hangs}))`;
    }
    const id = columns.some((c) => c.name === 'id') ? 't.id' : 't.rowid';
    db.exec(
      `CREATE TEMP VIEW seen_${table} AS SELECT t.rowid AS row, ${id} AS id FROM main.${table} t WHERE ${open(table, where)}`,
    );
    busy.delete(table);
    done.add(table);
  };
  if (!everything) for (const table of covered) seen(table);

  /** Covers one table with a view: some rows, some columns changed. */
  const view = (table: string, where: string, changed: Record<string, string>) => {
    const columns = db.pragma(`main.table_xinfo(${table})`) as Column[];
    const body = columns.map((c) =>
      changed[c.name] === undefined ? `t.${c.name}` : `${changed[c.name] ?? ''} AS ${c.name}`,
    );
    db.exec(
      `CREATE TEMP VIEW ${table} AS SELECT ${body.join(', ')}, t.rowid AS rowid FROM main.${table} t WHERE ${where}`,
    );
  };
  const custom = (type: string, column = 'custom', at = '$') => {
    const keys = customKeys(type);
    return keys.length === 0
      ? null
      : `json_remove(t.${column}, ${keys.map((k) => quote(`${at}."${k}"`)).join(', ')})`;
  };
  const masked = (table: string): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!everything) {
      for (const k of links.get(table) ?? []) {
        if (covered.has(k.table)) {
          out[k.from] =
            `CASE WHEN t.${k.from} IN (SELECT id FROM temp.seen_${k.table}) THEN t.${k.from} END`;
        }
      }
    }
    for (const [type, name] of Object.entries(CUSTOM_TABLES)) {
      const without = name === table ? custom(type) : null;
      if (without !== null) out.custom = without;
    }
    if (table === 'deals' && hidden.includes('deal.amount')) out.amount_cents = 'NULL';
    if (table === 'events' && hidden.length > 0) {
      const paths = hidden.flatMap((h) => {
        if (h === 'notes') return ['$.notes', '$.preview'];
        if (h === 'deal.amount') return ['$.amountCents', '$.changes.amountCents'];
        const key = h.split('.custom.')[1] ?? '';
        return [`$.custom."${key}"`, `$.changes."custom.${key}"`];
      });
      out.properties = `json_remove(t.properties, ${paths.map(quote).join(', ')})`;
    }
    return out;
  };

  const plain = Object.keys(CUSTOM_TABLES).map((t) => CUSTOM_TABLES[t] ?? '');
  const toCover = everything
    ? new Set([
        ...plain,
        'events',
        'notes',
        'call_notes',
        'contact_merges',
        'enrollment_steps',
        ...Object.keys(rules),
        ...shut.keys(),
      ])
    : new Set([...covered, ...Object.keys(rules), ...shut.keys()].filter((t) => tables.has(t)));
  // Copies of whole records and filled-in texts: nothing in them says which part is hidden.
  const copies = hidden.length > 0 ? ['contact_merges', 'enrollment_steps', 'ai_agent_runs'] : [];
  // The special rules look at the views of contacts, so those come first.
  const order = [...toCover].sort((a, b) => Number(a in rules) - Number(b in rules));
  if (everything) {
    for (const t of ['contacts', 'companies', 'deals']) {
      db.exec(
        `CREATE TEMP VIEW seen_${t} AS SELECT t.rowid AS row, t.id AS id FROM main.${t} t WHERE ${open(t, '1')}`,
      );
    }
  }
  for (const table of order) {
    const rule =
      copies.includes(table) ||
      (['notes', 'call_notes'].includes(table) && hidden.includes('notes'))
        ? '0'
        : (rules[table] ??
          (everything || !covered.has(table)
            ? '1'
            : `t.rowid IN (SELECT row FROM temp.seen_${table})`));
    view(table, open(table, rule), masked(table));
  }
}

/** Whether this person sees only part of the records or fields. */
export function isLimited(user: Pick<User, 'sees' | 'hiddenFields'>): boolean {
  return user.sees !== 'all' || user.hiddenFields.length > 0;
}

/** The same, also counting a sealed client that is kept from them. */
export const seesPart = (user: Pick<Seer, 'sees' | 'hiddenFields' | 'sealedOut'>): boolean =>
  isLimited(user) || (user.sealedOut ?? []).length > 0;

/**
 * Runs `work` with a ctx that sees only what `user` may see. For someone who sees everything
 * it is the ctx itself. The special connection is closed when the work is done.
 */
export async function seenBy<T>(
  ctx: Ctx,
  user: Seer,
  work: (ctx: Ctx) => T | Promise<T>,
): Promise<T> {
  if (!seesPart(user)) return work(ctx);
  const db = coveredDatabase(ctx, user);
  try {
    return await work({ ...ctx, db });
  } catch (error) {
    throw plainError(error);
  } finally {
    db.close();
  }
}

/** The same for work that is done at once (the MCP tools). */
export function seenByNow<T>(ctx: Ctx, user: Seer, work: (ctx: Ctx) => T): T {
  if (!seesPart(user)) return work(ctx);
  const db = coveredDatabase(ctx, user);
  try {
    return work({ ...ctx, db });
  } catch (error) {
    throw plainError(error);
  } finally {
    db.close();
  }
}

function coveredDatabase(ctx: Ctx, user: Seer): Db {
  // Without a file (tests), a copy. The app always has one.
  const db = ctx.db.memory ? new Database(ctx.db.serialize()) : openDatabase(ctx.db.name);
  try {
    cover(db, user);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Writing through the covered connection is refused by the database; say why. */
function plainError(error: unknown): unknown {
  return error instanceof Error && /because it is a view|no such table: temp/.test(error.message)
    ? new SamError('FORBIDDEN', NOT_FOR_LIMITED, { cause: error })
    : error;
}

export const NOT_FOR_LIMITED =
  'This reaches records or fields that are hidden from you. Ask an owner or admin to do it.';

/** Every table whose rows can be asked for by id and that a view covers. */
function hiddenIds(ctx: Ctx, limited: Ctx, ids: string[]): Set<string> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const views = (
    limited.db
      .prepare(
        "SELECT name FROM temp.sqlite_master WHERE type = 'view' AND name NOT GLOB 'seen_*' AND name NOT GLOB 'shut_*'",
      )
      .pluck()
      .all() as string[]
  ).filter((t) => (ctx.db.pragma(`table_xinfo(${t})`) as Column[]).some((c) => c.name === 'id'));
  const asked = JSON.stringify(ids);
  for (const t of views) {
    const there = ctx.db
      .prepare(`SELECT id FROM main.${t} WHERE id IN (SELECT value FROM json_each(?))`)
      .pluck()
      .all(asked) as string[];
    if (there.length === 0) continue;
    const shown = new Set(
      limited.db
        .prepare(`SELECT id FROM temp.${t} WHERE id IN (SELECT value FROM json_each(?))`)
        .pluck()
        .all(asked) as string[],
    );
    for (const id of there) if (!shown.has(id)) out.add(id);
  }
  return out;
}

function strings(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      strings(v, out);
    }
  }
  return out;
}

const empty = (v: unknown) => v === undefined || v === null || v === '';

/**
 * Checks a change someone limited asks for: every id in it must be of something they see, and
 * it may not set or use a field hidden from them. Returns the request with empty values for
 * hidden fields taken out, so a form that never showed a field can't wipe it.
 */
export function assertMayTouch<T>(
  ctx: Ctx,
  limited: Ctx,
  user: User,
  args: T,
  about: { creating: boolean; deal: boolean; note?: boolean },
): T {
  const all = [...strings(args)];
  // Ids are short and have no spaces; anything else can't be one.
  if (
    hiddenIds(
      ctx,
      limited,
      all.filter((s) => s.length <= 100 && !/\s/.test(s)),
    ).size > 0
  ) {
    throw new SamError('NOT_FOUND', 'That record was not found');
  }
  const hidden = allHidden(ctx.db, user.hiddenFields);
  const keys = new Set(hidden.flatMap((h) => h.split('.custom.')[1] ?? []));
  const refuse = () => {
    throw new SamError('FORBIDDEN', 'That uses a field that is hidden from you');
  };
  // "custom.salary" in a filter, a merge tag or a bulk change.
  if (all.some((s) => [...keys].some((k) => new RegExp(`custom\\.${k}\\b`).test(s)))) refuse();
  if (hidden.includes('notes') && about.note === true) refuse();
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, v]) => {
        if (about.deal && hidden.includes('deal.amount') && /^amount(Cents)?$/.test(k)) {
          if (empty(v)) return [];
          if (!about.creating) refuse();
        }
        if (k === 'custom' && v !== null && typeof v === 'object' && !Array.isArray(v)) {
          return [
            [
              k,
              Object.fromEntries(
                Object.entries(v as object).filter(([key, x]) => {
                  if (!keys.has(key)) return true;
                  if (!empty(x) && !about.creating) refuse();
                  return !empty(x);
                }),
              ),
            ],
          ];
        }
        return [[k, clean(v)]];
      }),
    );
  };
  return clean(args) as T;
}

/**
 * A form shows a hidden link or amount as blank and sends it back blank. Takes such blanks
 * out of the change, so saving a form never removes what the person couldn't see.
 */
export function keepHiddenLinks(
  ctx: Ctx,
  limited: Ctx,
  table: string,
  id: string,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const sql = `SELECT * FROM ${table} WHERE id = ?`;
  const real = ctx.db.prepare(sql).get(id) as Record<string, unknown> | undefined;
  const shown = limited.db.prepare(sql).get(id) as Record<string, unknown> | undefined;
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => {
      const column = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      return !(empty(value) && real?.[column] != null && shown?.[column] == null);
    }),
  );
}

/**
 * The answer to a change, without what the person may not see: hidden records are dropped,
 * links to them are blank and hidden fields are left out. Takes plain JSON.
 */
export function onlySeen(ctx: Ctx, limited: Ctx, user: User, plain: unknown): unknown {
  const secret = hiddenIds(
    ctx,
    limited,
    [...strings(plain)].filter((s) => s.length <= 100),
  );
  const hidden = allHidden(ctx.db, user.hiddenFields);
  const keys = new Set(hidden.flatMap((h) => h.split('.custom.')[1] ?? []));
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return secret.has(value) ? null : value;
    if (Array.isArray(value)) return value.map(walk).filter((v) => v !== DROPPED);
    if (value === null || typeof value !== 'object') return value;
    const o = value as Record<string, unknown>;
    if (typeof o.id === 'string' && secret.has(o.id)) return DROPPED;
    return Object.fromEntries(
      Object.entries(o).flatMap(([k, v]): [string, unknown][] => {
        if (hidden.includes('deal.amount') && 'stageId' in o && k.startsWith('amount'))
          return [[k, null]];
        if (k === 'custom' && v !== null && typeof v === 'object' && !Array.isArray(v)) {
          return [[k, Object.fromEntries(Object.entries(v).filter(([key]) => !keys.has(key)))]];
        }
        const w = walk(v);
        return [[k, w === DROPPED ? null : w]];
      }),
    );
  };
  const out = walk(plain);
  return out === DROPPED ? null : out;
}
const DROPPED = Symbol('hidden');
