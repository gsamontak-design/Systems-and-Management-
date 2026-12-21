import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { addNote, createTask, type Note, type Task } from './activities.js';
import { getContact, updateContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { listCustomFields } from './customFields.js';
import { notFound, parseInput } from './validation.js';

/**
 * Call scripts (like HubSpot playbooks and Salesforce guided selling): the questions to
 * ask on a call or at a meeting. The answers go on the contact as a note, answers marked
 * "save to" fill in the contact's details, and a follow-up task can be made in one go.
 */
export const QUESTION_TYPES = ['text', 'long', 'choice', 'number', 'yesno'] as const;
const SAVE_TO = ['firstName', 'lastName', 'phone'] as const;

const questionSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'must be lower_snake_case'),
    label: z.string().trim().min(1).max(300),
    type: z.enum(QUESTION_TYPES),
    options: z.array(z.string().trim().min(1).max(100)).min(2).max(20).optional(),
    required: z.boolean().optional(),
    /** Saves the answer on the contact: "firstName", "phone", "custom.budget"... */
    saveTo: z
      .union([z.enum(SAVE_TO), z.string().regex(/^custom\.[a-z][a-z0-9_]{0,62}$/)])
      .optional(),
  })
  .strict();
export type PlaybookQuestion = z.infer<typeof questionSchema>;

const playbookSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).nullable().optional(),
    questions: z.array(questionSchema).min(1).max(40),
  })
  .strict();
export type PlaybookInput = z.input<typeof playbookSchema>;

export interface Playbook {
  id: string;
  name: string;
  description: string | null;
  questions: PlaybookQuestion[];
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  description: string | null;
  questions: string;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): Playbook => ({
  id: r.id,
  name: r.name,
  description: r.description,
  questions: JSON.parse(r.questions) as PlaybookQuestion[],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function check(ctx: Ctx, v: z.infer<typeof playbookSchema>, except = ''): void {
  const problems: string[] = [];
  const keys = new Set<string>();
  const targets = new Set<string>();
  const customs = new Set(
    listCustomFields(ctx, 'contact').flatMap((f) => (f.formula === null ? [f.key] : [])),
  );
  for (const q of v.questions) {
    if (keys.has(q.key)) problems.push(`two questions are called ${q.key}`);
    keys.add(q.key);
    if (q.type === 'choice' && q.options === undefined) {
      problems.push(`"${q.label}" needs choices`);
    }
    if (q.type !== 'choice' && q.options !== undefined) {
      problems.push(`only choice questions have choices ("${q.label}")`);
    }
    if (q.saveTo !== undefined) {
      if (targets.has(q.saveTo)) problems.push(`two questions save to ${q.saveTo}`);
      targets.add(q.saveTo);
      if (q.saveTo.startsWith('custom.') && !customs.has(q.saveTo.slice(7))) {
        problems.push(`"${q.label}" saves to unknown field ${q.saveTo.slice(7)}`);
      }
    }
  }
  if (problems.length > 0) throw new SamError('VALIDATION', `Call script: ${problems.join('; ')}`);
  const clash = ctx.db
    .prepare('SELECT 1 FROM playbooks WHERE name = ? AND id <> ?')
    .get(v.name, except);
  if (clash !== undefined) {
    throw new SamError('CONFLICT', `There is already a call script called "${v.name}"`);
  }
}

export function getPlaybook(ctx: Ctx, id: string): Playbook {
  const row = ctx.db.prepare('SELECT * FROM playbooks WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Call script', id);
  return fromRow(row);
}

export function listPlaybooks(ctx: Ctx): Playbook[] {
  return (ctx.db.prepare('SELECT * FROM playbooks ORDER BY name').all() as Row[]).map(fromRow);
}

export function createPlaybook(ctx: Ctx, input: PlaybookInput): Playbook {
  const v = parseInput(playbookSchema, input, 'call script');
  check(ctx, v);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      'INSERT INTO playbooks (id, name, description, questions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, v.name, v.description ?? null, JSON.stringify(v.questions), now, now);
  return getPlaybook(ctx, id);
}

export function updatePlaybook(ctx: Ctx, id: string, input: PlaybookInput): Playbook {
  const old = getPlaybook(ctx, id);
  const v = parseInput(playbookSchema, input, 'call script');
  check(ctx, v, old.id);
  ctx.db
    .prepare(
      'UPDATE playbooks SET name = ?, description = ?, questions = ?, updated_at = ? WHERE id = ?',
    )
    .run(v.name, v.description ?? null, JSON.stringify(v.questions), timestamp(ctx), old.id);
  return getPlaybook(ctx, old.id);
}

export function deletePlaybook(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM playbooks WHERE id = ?').run(getPlaybook(ctx, id).id);
}

const runSchema = z
  .object({
    answers: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    /** Makes a follow-up task this many days from now. */
    followUpInDays: z.number().int().min(0).max(365).optional(),
  })
  .strict();

const YES = new Set(['yes', 'true', '1', 'y']);
const NO = new Set(['no', 'false', '0', 'n']);

function answerFor(q: PlaybookQuestion, raw: string | number | boolean | undefined) {
  const empty = raw === undefined || (typeof raw === 'string' && raw.trim() === '');
  if (empty) {
    if (q.required === true) throw new SamError('VALIDATION', `Answer "${q.label}"`);
    return undefined;
  }
  switch (q.type) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(n)) throw new SamError('VALIDATION', `"${q.label}" needs a number`);
      return n;
    }
    case 'yesno': {
      if (typeof raw === 'boolean') return raw;
      const t = String(raw).trim().toLowerCase();
      if (YES.has(t)) return true;
      if (NO.has(t)) return false;
      throw new SamError('VALIDATION', `"${q.label}" needs yes or no`);
    }
    case 'choice': {
      const t = String(raw).trim();
      if (!(q.options ?? []).includes(t)) {
        throw new SamError(
          'VALIDATION',
          `"${q.label}" needs one of: ${(q.options ?? []).join(', ')}`,
        );
      }
      return t;
    }
    default:
      return String(raw)
        .trim()
        .slice(0, q.type === 'long' ? 5000 : 500);
  }
}

const shown = (v: string | number | boolean) =>
  v === true ? 'Yes' : v === false ? 'No' : String(v);

/** Saves the answers from a call: a note, the contact's details, and a follow-up task. */
export function runPlaybook(
  ctx: Ctx,
  playbookId: string,
  contactId: string,
  input: z.input<typeof runSchema>,
): { note: Note; contact: Contact; task: Task | null } {
  const book = getPlaybook(ctx, playbookId);
  const contact = getContact(ctx, contactId);
  const v = parseInput(runSchema, input, 'call answers');
  const unknown = Object.keys(v.answers).filter((k) => !book.questions.some((q) => q.key === k));
  if (unknown.length > 0) {
    throw new SamError('VALIDATION', `Not in this call script: ${unknown.join(', ')}`);
  }
  const answers: Record<string, string | number | boolean> = {};
  for (const q of book.questions) {
    const a = answerFor(q, v.answers[q.key]);
    if (a !== undefined) answers[q.key] = a;
  }
  if (Object.keys(answers).length === 0) {
    throw new SamError('VALIDATION', 'Answer at least one question');
  }
  const patch: Record<string, string> = {};
  const custom: Record<string, string | number | boolean> = {};
  for (const q of book.questions) {
    const a = answers[q.key];
    if (a === undefined || q.saveTo === undefined) continue;
    if (q.saveTo.startsWith('custom.')) custom[q.saveTo.slice(7)] = a;
    else patch[q.saveTo] = String(a);
  }
  const lines = book.questions.flatMap((q) => {
    const a = answers[q.key];
    return a === undefined ? [] : [`- ${q.label}: ${shown(a)}`];
  });
  return ctx.db.transaction(() => {
    const changed =
      Object.keys(patch).length === 0 && Object.keys(custom).length === 0
        ? contact
        : updateContact(ctx, contact.id, {
            ...patch,
            ...(Object.keys(custom).length === 0 ? {} : { custom }),
          });
    const note = addNote(ctx, {
      contactId: contact.id,
      body: `${book.name}\n${lines.join('\n')}`,
    });
    let task: Task | null = null;
    if (v.followUpInDays !== undefined) {
      const due = new Date(ctx.now().getTime() + v.followUpInDays * 86_400_000);
      const who = [contact.firstName, contact.lastName].filter((x) => x !== null).join(' ');
      task = createTask(ctx, {
        title: `Follow up with ${who === '' ? (contact.email ?? 'contact') : who} (${book.name})`,
        contactId: contact.id,
        dueAt: due.toISOString(),
      });
    }
    recordEvent(ctx, {
      type: 'playbook.completed',
      contactId: contact.id,
      source: 'user',
      properties: { playbookId: book.id, name: book.name, answers },
    });
    return { note, contact: changed, task };
  })();
}
