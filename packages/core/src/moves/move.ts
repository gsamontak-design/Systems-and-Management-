import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import {
  getSubscription,
  isErasedAddress,
  subscribe,
  suppress,
  suppressionReason,
  unsubscribe,
} from '../channels/consent.js';
import { addNote, createTask, setTaskDone } from '../crm/activities.js';
import { createCompany, findCompanyByDomain, getCompany, updateCompany } from '../crm/companies.js';
import { createContact, findContactByEmail, getContact, updateContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { createDeal } from '../crm/deals.js';
import { eraseHistory } from '../crm/history.js';
import { findCompanyByName } from '../crm/import.js';
import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { createPipeline, listPipelines } from '../crm/pipelines.js';
import { notFound, parseInput } from '../crm/validation.js';
import { currencyInput } from '../revenue/money.js';
import { audit } from '../team/audit.js';
import {
  MOVE_SOURCES,
  readExport,
  type MovedCompany,
  type MovedDeal,
  type MovedFile,
  type MovedItem,
  type MovedPerson,
  type MoveSource,
} from './exports.js';

/**
 * Moving in from HubSpot, Mailchimp or Salesforce with the files they export. Everything keeps
 * its real date, starts no automation, and is remembered by the id the other program gave it:
 * moving again adds only what is new, and a move can be undone.
 */
const KINDS = ['company', 'contact', 'deal', 'note', 'task', 'pipeline'] as const;
type Kind = (typeof KINDS)[number];
const TABLES: Record<Kind, string> = {
  company: 'companies',
  contact: 'contacts',
  deal: 'deals',
  note: 'notes',
  task: 'tasks',
  pipeline: 'pipelines',
};
const NAMES: Record<MoveSource, string> = {
  hubspot: 'HubSpot',
  mailchimp: 'Mailchimp',
  salesforce: 'Salesforce',
};

const moveInput = z
  .object({
    source: z.enum(MOVE_SOURCES),
    files: z
      .array(z.object({ name: z.string().min(1).max(300), csv: z.string().min(1) }).strict())
      .min(1, 'choose at least one file')
      .max(40),
    /** Only says what would happen. */
    dryRun: z.boolean().optional(),
  })
  .strict();

export interface MoveReport {
  files: {
    name: string;
    what: MovedFile['what'];
    rows: number;
    /** Columns SAM has no place for. */
    columnsLeft: string[];
    /** Lines without what is needed, or deleted in the other program. */
    leftOut: number;
  }[];
  made: Record<Exclude<Kind, 'pipeline'>, number>;
  /** Records that were in SAM already; only what they missed was filled in. */
  known: number;
  pipelines: string[];
  subscribed: number;
  unsubscribed: number;
  dead: number;
  /** People who said what they want in SAM later than in the file: that stays. */
  keptAsIs: number;
  problems: { file: string; line: number; message: string }[];
}
export interface MoveResult extends MoveReport {
  /** Null for a trial. */
  id: string | null;
}

class Trial extends Error {}

export function moveIn(ctx: Ctx, input: z.input<typeof moveInput>): MoveResult {
  const v = parseInput(moveInput, input, 'files to move in');
  const files = v.files.map((f) => readExport(v.source, f.name, f.csv));
  if (files.every((f) => f.rows.length === 0)) {
    throw new SamError(
      'VALIDATION',
      `None of these files looks like one ${NAMES[v.source]} exports. Choose the CSV files as they came.`,
    );
  }
  const id = ctx.newId();
  const mover = new Mover(ctx, v.source, id, files);
  try {
    ctx.db.transaction(() => {
      mover.run();
      if (v.dryRun === true) throw new Trial();
    })();
  } catch (error) {
    if (!(error instanceof Trial)) throw error;
    return { id: null, ...mover.report };
  }
  return { id, ...mover.report };
}

class Mover {
  readonly report: MoveReport;

  constructor(
    private readonly ctx: Ctx,
    private readonly source: MoveSource,
    private readonly id: string,
    private readonly files: MovedFile[],
  ) {
    this.report = {
      files: files.map((f) => ({
        name: f.name,
        what: f.what,
        rows: f.rows.length,
        columnsLeft: f.columnsLeft,
        leftOut: f.unread.length,
      })),
      made: { company: 0, contact: 0, deal: 0, note: 0, task: 0 },
      known: 0,
      pipelines: [],
      subscribed: 0,
      unsubscribed: 0,
      dead: 0,
      keptAsIs: 0,
      problems: [],
    };
  }

  run(): void {
    const { ctx } = this;
    ctx.db
      .prepare('INSERT INTO moves (id, source, by_name, report, made_at) VALUES (?, ?, ?, ?, ?)')
      .run(this.id, this.source, ctx.actor?.name ?? null, '{}', timestamp(ctx));
    for (const f of this.files)
      if (f.what === 'companies')
        this.each(f.name, f.rows, (r) => {
          this.company(r);
        });
    for (const f of this.files)
      if (f.what === 'contacts')
        this.each(f.name, f.rows, (r) => {
          this.person(r);
        });
    for (const f of this.files) if (f.what === 'deals') this.pipelines(f.rows);
    for (const f of this.files)
      if (f.what === 'deals')
        this.each(f.name, f.rows, (r) => {
          this.deal(r);
        });
    for (const f of this.files)
      if (f.what === 'history')
        this.each(f.name, f.rows, (r) => {
          this.item(r);
        });
    for (const kind of KINDS) {
      if (kind === 'pipeline') continue;
      ctx.db
        .prepare(
          `UPDATE move_records SET stamp = (SELECT updated_at FROM ${TABLES[kind]} WHERE id = record_id)
           WHERE move_id = ? AND kind = ?`,
        )
        .run(this.id, kind);
    }
    // What went wrong can name people, so only the numbers are kept.
    const { problems, ...numbers } = this.report;
    ctx.db
      .prepare('UPDATE moves SET report = ? WHERE id = ?')
      .run(JSON.stringify({ ...numbers, problems: problems.length }), this.id);
    audit(ctx, {
      action: 'move.made',
      objectType: 'move',
      objectId: this.id,
      summary: `Moved in from ${NAMES[this.source]}: ${String(this.report.made.contact)} people, ${String(this.report.made.company)} companies, ${String(this.report.made.deal)} deals`,
    });
  }

  private each<T extends { line: number }>(file: string, rows: T[], save: (row: T) => void) {
    for (const row of rows) {
      const before = structuredClone({ ...this.report, files: [], problems: [], pipelines: [] });
      try {
        this.ctx.db.transaction(() => {
          save.call(this, row);
        })();
      } catch (error) {
        if (!isSamError(error)) throw error;
        // The row was put back, so it doesn't count.
        const { files, problems, pipelines } = this.report;
        Object.assign(this.report, before, { files, problems, pipelines });
        problems.push({ file, line: row.line, message: error.message });
      }
    }
  }

  /** SAM at the moment something really happened. */
  private then(at: string | null): Ctx {
    const { ctx } = this;
    const real = at === null || Date.parse(at) > ctx.now().getTime() ? timestamp(ctx) : at;
    return { ...ctx, now: () => new Date(real), importing: true, past: true };
  }

  /** The record an earlier move, or this one, made of it or matched it with. */
  private find(kind: Kind, ext: string): { id: string; since: string } | null {
    const row = this.ctx.db
      .prepare(
        `SELECT r.record_id AS id, m.made_at AS since FROM move_records r JOIN moves m ON m.id = r.move_id
         WHERE r.kind = ? AND r.external_id = ? AND m.source = ? ORDER BY m.made_at DESC, m.id DESC`,
      )
      .all(kind, ext, this.source) as { id: string; since: string }[];
    const there = this.ctx.db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id = ?`);
    return row.find((r) => there.get(r.id) !== undefined) ?? null;
  }

  private keep(kind: Kind, ext: string, recordId: string, made: boolean, filled: object = {}) {
    this.ctx.db
      .prepare(
        `INSERT INTO move_records (move_id, kind, external_id, record_id, made, filled)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        this.id,
        kind,
        ext,
        recordId,
        made ? 1 : 0,
        Object.keys(filled).length === 0 ? null : JSON.stringify(filled),
      );
    if (made && kind !== 'pipeline') this.report.made[kind] += 1;
    if (!made) this.report.known += 1;
  }

  private company(c: MovedCompany): string {
    const { ctx } = this;
    const then = this.then(c.createdAt);
    const { name, domain, industry, country, region, postcode } = c;
    const values = { domain, industry, country, region, postcode };
    const known =
      this.find('company', c.ext)?.id ??
      (domain === null ? undefined : findCompanyByDomain(ctx, domain)?.id) ??
      findCompanyByName(ctx, name);
    if (known === null) {
      const { id } = createCompany(then, { name, ...values });
      this.keep('company', c.ext, id, true);
      return id;
    }
    const filled = missing(getCompany(ctx, known), values);
    if (Object.keys(filled).length > 0)
      updateCompany({ ...ctx, importing: true, past: true }, known, filled);
    this.keep('company', c.ext, known, false, filled);
    return known;
  }

  private companyOf(p: MovedPerson): string | null {
    if (p.companyExt !== null) {
      const known = this.find('company', p.companyExt);
      if (known !== null) return known.id;
    }
    if (p.companyName === null) return null;
    const ext = `name ${p.companyName.toLowerCase()}`;
    return (
      this.find('company', ext)?.id ??
      findCompanyByName(this.ctx, p.companyName) ??
      this.company({
        line: p.line,
        ext,
        name: p.companyName,
        domain: null,
        industry: null,
        country: null,
        region: null,
        postcode: null,
        createdAt: p.createdAt,
      })
    );
  }

  private person(p: MovedPerson): void {
    const { ctx } = this;
    const then = this.then(p.createdAt);
    const email = p.email === null ? null : normalizeEmail(p.email);
    const phone = p.phone === null ? null : normalizePhone(p.phone);
    const earlier = this.find('contact', p.ext);
    const known =
      earlier?.id ?? (email === null ? undefined : findContactByEmail(ctx, email)?.id) ?? null;
    if (
      known === null &&
      ((email !== null && isErasedAddress(ctx, 'email', email)) ||
        (phone !== null && isErasedAddress(ctx, 'sms', phone)))
    ) {
      throw new SamError(
        'CONFLICT',
        'This person asked for their data to be erased, so they are not added again',
      );
    }
    const companyId = this.companyOf(p);
    const { firstName, lastName } = p;
    let id: string;
    let filled: Record<string, unknown> = {};
    if (known === null) {
      id = createContact(then, {
        email,
        firstName,
        lastName,
        phone,
        companyId,
        source: NAMES[this.source],
        ...(p.lifecycleStage === null ? {} : { lifecycleStage: p.lifecycleStage }),
      }).id;
    } else {
      id = known;
      filled = missing(getContact(ctx, id), { firstName, lastName, phone, companyId });
      if (Object.keys(filled).length > 0) {
        updateContact({ ...ctx, importing: true, past: true }, id, filled);
      }
    }
    if (this.consent(p, id, email, earlier?.since ?? null)) filled.subscribed = true;
    this.keep('contact', p.ext, id, known === null, filled);
    if (p.note !== null && this.find('note', `of ${p.ext}`) === null) {
      const note = addNote(then, { body: p.note.slice(0, 20_000), contactId: id });
      this.keep('note', `of ${p.ext}`, note.id, true);
    }
  }

  /** A "no" always comes along. A "yes" only where the program says so, and never over a "no". */
  private consent(p: MovedPerson, id: string, email: string | null, since: string | null): boolean {
    if (email === null || p.marketing === null) return false;
    const { ctx } = this;
    const then = this.then(p.marketingAt);
    const source = `${NAMES[this.source]} export`;
    const now = getSubscription(ctx, id, 'email');
    if (p.marketing === 'dead') {
      if (suppressionReason(ctx, 'email', email) === null) this.report.dead += 1;
      suppress(then, 'email', email, 'hard_bounce');
      return false;
    }
    if (p.marketing === 'no') {
      if (now?.status === 'unsubscribed') return false;
      const said = p.marketingAt ?? since;
      if (now !== null && said !== null && now.updatedAt > said) {
        this.report.keptAsIs += 1;
        return false;
      }
      unsubscribe(then, id, 'email', source);
      this.report.unsubscribed += 1;
      return false;
    }
    if (now !== null || suppressionReason(ctx, 'email', email) !== null) return false;
    subscribe(then, id, { channel: 'email', basis: 'consent', source });
    this.report.subscribed += 1;
    return true;
  }

  /** The other program's pipelines and stages, made where SAM has none of that name. */
  private pipelines(deals: MovedDeal[]): void {
    const { ctx } = this;
    const wanted = new Map<string, Map<string, MovedDeal['outcome']>>();
    for (const d of deals) {
      if (this.find('deal', d.ext) !== null) continue;
      const stages = wanted.get(d.pipeline) ?? new Map<string, MovedDeal['outcome']>();
      if (![...stages.keys()].some((s) => same(s, d.stage))) stages.set(d.stage, d.outcome);
      wanted.set(d.pipeline, stages);
    }
    for (const [name, stages] of wanted) {
      const has = this.pipeline(name, [...stages.keys()]);
      if (has !== undefined) continue;
      const taken = listPipelines(ctx).some((p) => same(p.name, name));
      const called = (taken ? `${name} (${NAMES[this.source]})` : name).slice(0, 100);
      const last = { open: 0, won: 1, lost: 2 };
      const all = [...stages].sort((a, b) => last[a[1]] - last[b[1]]);
      // A pipeline needs a way to win and to lose, also when no deal got there.
      if (!all.some((s) => s[1] === 'won')) all.push(['Closed won', 'won']);
      if (!all.some((s) => s[1] === 'lost')) all.push(['Closed lost', 'lost']);
      if (!all.some((s) => s[1] === 'open')) all.unshift(['New', 'open']);
      const made = createPipeline(ctx, {
        name: called,
        stages: all.map(([stage, outcome]) => ({ name: stage.slice(0, 100), outcome })),
      });
      this.keep('pipeline', `${name} ${String(this.report.pipelines.length)}`, made.id, true);
      this.report.pipelines.push(called);
    }
  }

  private pipeline(name: string, stages: string[]) {
    const own = `${name} (${NAMES[this.source]})`;
    return listPipelines(this.ctx).find(
      (p) =>
        (same(p.name, name) || same(p.name, own)) &&
        stages.every((s) => p.stages.some((x) => same(x.name, s))),
    );
  }

  private deal(d: MovedDeal): void {
    const { ctx } = this;
    const known = this.find('deal', d.ext);
    if (known !== null) {
      this.keep('deal', d.ext, known.id, false);
      return;
    }
    const pipeline = this.pipeline(d.pipeline, [d.stage]);
    const stage = pipeline?.stages.find((s) => same(s.name, d.stage));
    if (pipeline === undefined || stage === undefined) {
      throw new SamError('CONFLICT', `SAM has no stage called “${d.stage}”`);
    }
    const first = (kind: Kind, exts: string[]) =>
      exts.map((x) => this.find(kind, x)?.id).find((x) => x !== undefined) ?? null;
    const currency = currencyInput.safeParse(d.currency ?? '');
    const contactId = first('contact', d.contactExts);
    const companyId =
      first('company', d.companyExts) ??
      (contactId === null ? null : getContact(ctx, contactId).companyId);
    const made = createDeal(this.then(d.createdAt), {
      name: d.name.slice(0, 200),
      pipelineId: pipeline.id,
      stageId: stage.id,
      amount: d.amountCents === null ? null : d.amountCents / 100,
      contactId,
      companyId,
      closeDate: d.closeDate?.slice(0, 10) ?? null,
      ...(currency.success ? { currency: currency.data } : {}),
    });
    // It was closed on its close date, not on the day it was made.
    if (stage.outcome !== 'open' && d.closeDate !== null) {
      const closed = this.then(d.closeDate).now().toISOString();
      ctx.db.prepare('UPDATE deals SET closed_at = ? WHERE id = ?').run(closed, made.id);
      ctx.db
        .prepare('UPDATE deal_stage_history SET changed_at = ? WHERE deal_id = ?')
        .run(closed, made.id);
    }
    this.keep('deal', d.ext, made.id, true);
  }

  private item(i: MovedItem): void {
    const known = this.find(i.kind, i.ext);
    if (known !== null) {
      this.keep(i.kind, i.ext, known.id, false);
      return;
    }
    const links: { contactId?: string; companyId?: string; dealId?: string } = {};
    for (const raw of i.about) {
      // HubSpot's files say what an id belongs to; Salesforce's ids are never used twice.
      const [, told, ext = raw] = /^(contact|company|deal) (.+)$/.exec(raw) ?? [];
      for (const kind of ['contact', 'company', 'deal'] as const) {
        if (told !== undefined && told !== kind) continue;
        const at = this.find(kind, ext);
        if (at !== null) links[`${kind}Id`] ??= at.id;
      }
    }
    if (Object.keys(links).length === 0) {
      throw new SamError('CONFLICT', 'It belongs to nobody in these files, so it was left out');
    }
    const then = this.then(i.createdAt);
    if (i.kind === 'note') {
      const body = [i.title, i.body ?? ''].filter((t) => t !== '').join('\n\n');
      this.keep('note', i.ext, addNote(then, { body: body.slice(0, 20_000), ...links }).id, true);
      return;
    }
    const task = createTask(then, {
      title: i.title.slice(0, 200),
      details: i.body === null || i.body === '' ? null : i.body.slice(0, 5000),
      dueAt: i.dueAt,
      ...links,
    });
    if (i.done) setTaskDone(this.then(i.dueAt ?? i.createdAt), task.id, true);
    this.keep('task', i.ext, task.id, true);
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The values that a record already in SAM has nothing for. */
function missing<T extends Record<string, unknown>>(now: object, values: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([k, v]) => v !== null && (now as Record<string, unknown>)[k] === null,
    ),
  ) as Partial<T>;
}

export interface MoveMade {
  id: string;
  source: MoveSource;
  by: string | null;
  madeAt: string;
  undoneAt: string | null;
  made: MoveReport['made'];
}

export function listMoves(ctx: Ctx): MoveMade[] {
  const rows = ctx.db.prepare('SELECT * FROM moves ORDER BY made_at DESC, id DESC').all() as {
    id: string;
    source: MoveSource;
    by_name: string | null;
    report: string;
    made_at: string;
    undone_at: string | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    by: r.by_name,
    madeAt: r.made_at,
    undoneAt: r.undone_at,
    made: (JSON.parse(r.report) as MoveReport).made,
  }));
}

/** Kept by SAM itself for a record, so they don't show that anyone used it. */
const OWN = new Set(['subscriptions', 'deal_stage_history', 'segment_members', 'pipeline_stages']);

/** Whether something in SAM was added to a record since, such as an invoice or an email. */
export function inUse(ctx: Ctx, table: string, id: string): boolean {
  const links = ctx.db
    .prepare(
      `SELECT m.name AS tbl, f."from" AS col FROM sqlite_schema m, pragma_foreign_key_list(m.name) f
       WHERE m.type = 'table' AND f."table" = ?`,
    )
    .all(table) as { tbl: string; col: string }[];
  return links.some(({ tbl, col }) => {
    if (OWN.has(tbl)) return false;
    // Only what happened after the move, not the history that came with it.
    const after = tbl === 'events' ? " AND source <> 'import'" : '';
    return (
      ctx.db.prepare(`SELECT 1 FROM "${tbl}" WHERE "${col}" = ?${after} LIMIT 1`).get(id) !==
      undefined
    );
  });
}

export interface UndoneMove {
  removed: number;
  /** Changed or used in SAM since, so they stay. */
  kept: number;
}

/**
 * Takes a move back: what it made goes, and what it filled in is emptied again. Anything worked
 * on since stays. Someone who said no to emails there stays unsubscribed here: a "no" is never
 * taken back by a machine.
 */
export function undoMove(ctx: Ctx, id: string): UndoneMove {
  const move = ctx.db.prepare('SELECT * FROM moves WHERE id = ?').get(id) as
    { source: MoveSource; undone_at: string | null } | undefined;
  if (move === undefined) throw notFound('Move', id);
  if (move.undone_at !== null) throw new SamError('CONFLICT', 'This was undone already');
  return ctx.db.transaction(() => {
    const result: UndoneMove = { removed: 0, kept: 0 };
    const records = ctx.db.prepare('SELECT * FROM move_records WHERE move_id = ? AND kind = ?');
    const forget = ctx.db.prepare('DELETE FROM move_records WHERE record_id = ?');
    for (const kind of ['note', 'task', 'deal', 'contact', 'company', 'pipeline'] as const) {
      const table = TABLES[kind];
      const now = ctx.db.prepare(`SELECT * FROM ${table} WHERE id = ?`);
      for (const r of records.all(id, kind) as {
        record_id: string;
        made: number;
        filled: string | null;
        stamp: string | null;
      }[]) {
        const record = now.get(r.record_id) as { updated_at?: string } | undefined;
        if (record === undefined) continue;
        if (r.made === 0) {
          empty(ctx, kind, r.record_id, r.filled);
          continue;
        }
        const changed = kind !== 'pipeline' && record.updated_at !== r.stamp;
        if (changed || inUse(ctx, table, r.record_id)) {
          if (kind !== 'pipeline') result.kept += 1;
          continue;
        }
        if (kind === 'contact' || kind === 'company' || kind === 'deal') {
          eraseHistory(ctx, kind, r.record_id);
          ctx.db
            .prepare(`DELETE FROM events WHERE ${kind}_id = ? AND source = 'import'`)
            .run(r.record_id);
        }
        if (kind === 'pipeline') {
          ctx.db.prepare('DELETE FROM pipeline_stages WHERE pipeline_id = ?').run(r.record_id);
        }
        ctx.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(r.record_id);
        forget.run(r.record_id);
        if (kind !== 'pipeline') result.removed += 1;
      }
    }
    ctx.db.prepare('UPDATE moves SET undone_at = ? WHERE id = ?').run(timestamp(ctx), id);
    audit(ctx, {
      action: 'move.undone',
      objectType: 'move',
      objectId: id,
      summary: `Undid moving in from ${NAMES[move.source]}: ${String(result.removed)} records taken out, ${String(result.kept)} kept`,
    });
    return result;
  })();
}

/** Empties what a move filled in on a record that was here before, where it is still the same. */
function empty(ctx: Ctx, kind: Kind, id: string, filled: string | null): void {
  if (filled === null || (kind !== 'contact' && kind !== 'company')) return;
  const { subscribed, ...fields } = JSON.parse(filled) as Record<string, unknown>;
  const now = (kind === 'contact' ? getContact(ctx, id) : getCompany(ctx, id)) as object;
  const back = Object.fromEntries(
    Object.entries(fields)
      .filter(([k, v]) => (now as Record<string, unknown>)[k] === v)
      .map(([k]) => [k, null]),
  );
  if (Object.keys(back).length > 0) {
    if (kind === 'contact') updateContact(ctx, id, back);
    else updateCompany(ctx, id, back);
  }
  if (subscribed === true) {
    ctx.db
      .prepare(
        `DELETE FROM subscriptions WHERE contact_id = ? AND channel = 'email'
           AND status = 'subscribed' AND source LIKE '% export'`,
      )
      .run(id);
  }
}
