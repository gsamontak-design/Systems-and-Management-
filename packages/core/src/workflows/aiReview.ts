import { emailContent } from '../channels/emailContent.js';
import { runRecord } from '../channels/recordFields.js';
import { expandSaved } from '../channels/savedBlockText.js';
import { fillFields, getTemplate, renderBody, TEMPLATE_TAG } from '../channels/templates.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import {
  definitionSchema,
  eventMatches,
  type WorkflowDefinition,
  type WorkflowNode,
} from './definition.js';
import { fillAsIs } from './forEach.js';
import { fillLayout, getPdfLayout, type PdfLayout } from './pdfLayouts.js';
import { liveDefinitions } from './uses.js';

/**
 * Words written by the AI are read by a person before a customer gets them. A step that
 * sends an email, a text or a survey waits for an OK when something it uses was written by
 * an AI step: directly ({{steps.x.text}}), or passed on through another step, a contact field,
 * a table, or an event that started this automation. Automations made before this rule are
 * covered too, because nothing is looked up on the step itself; only an owner can switch the
 * wait off, one step at a time (`aiReview: false`).
 */
type ActionNode = Extract<WorkflowNode, { type: 'action' }>;

/** Who field history credits when an automation saves words the AI wrote... */
export const AI_TEXT = 'AI text in an automation';
/** ...and when the AI only sorted something or pulled a detail out of a message. */
export const AI_DETAIL = 'AI in an automation';

const WRITERS = new Set(['ai_write', 'ai_summarise', 'ai_agent']);
const SENDERS: Record<string, string> = {
  send_email: 'email',
  send_sms: 'text message',
  send_survey: 'survey',
};

/** Every {{tag}} in a value, however deep. */
function tagsIn(value: unknown): string[] {
  const json = JSON.stringify(value ?? null);
  return [...json.matchAll(TEMPLATE_TAG)].map((m) => m[1] ?? '');
}

/** What a step really does: for "Repeat for each item", the action it repeats. */
function realAction(node: ActionNode): { action: string; params: Record<string, unknown> } {
  const params = node.params ?? {};
  if (node.action !== 'for_each') return { action: node.action, params };
  return {
    action: typeof params.action === 'string' ? params.action : '',
    params: (params.params ?? {}) as Record<string, unknown>,
  };
}

/** Where words the AI wrote can turn up, across every automation. */
interface Spread {
  fields: Set<string>;
  events: Set<string>;
  tables: Set<string>;
}

const FIELD_PARTS: Record<string, string[]> = { fullName: ['firstName', 'lastName'] };

function tagIsAi(tag: string, def: WorkflowDefinition, steps: Set<string>, all: Spread): boolean {
  if (tag.startsWith('steps.')) return steps.has(tag.split('.')[1] ?? '');
  if (tag.startsWith('trigger.')) {
    const t = def.trigger;
    return t.type === 'event' && [...all.events].some((e) => eventMatches(t.eventType, e));
  }
  return (FIELD_PARTS[tag] ?? [tag]).some((f) => all.fields.has(f));
}

/** Adds the steps of one automation that make or pass on AI words, and where they put them. */
function follow(ctx: Ctx, def: WorkflowDefinition, steps: Set<string>, all: Spread): void {
  const table = (ref: unknown): string =>
    (ctx.db
      .prepare('SELECT id FROM lookup_tables WHERE id = ? OR lower(name) = lower(?)')
      .pluck()
      .get(String(ref), String(ref)) as string | undefined) ?? '';
  for (const node of def.nodes) {
    if (node.type !== 'action') continue;
    const { action, params } = realAction(node);
    // Sorting only ever gives back one of the categories the business typed.
    if (action === 'ai_sort') continue;
    const passesOn =
      WRITERS.has(action) ||
      (action === 'find_row' && all.tables.has(table(params.table))) ||
      tagsIn(node.params).some((t) => tagIsAi(t, def, steps, all));
    if (!passesOn) continue;
    steps.add(node.id);
    if (action === 'update_contact') {
      const { custom, ...own } = params;
      for (const k of Object.keys(own)) all.fields.add(k);
      for (const k of Object.keys(custom ?? {})) all.fields.add(`custom.${k}`);
    }
    if (action === 'tidy_data' && typeof params.field === 'string') all.fields.add(params.field);
    if (action === 'ai_extract') {
      for (const f of (params.fields ?? []) as { saveTo?: string }[]) {
        if (f.saveTo !== undefined) all.fields.add(`custom.${f.saveTo}`);
      }
    }
    if (
      action === 'ai_agent' &&
      (params.agent !== undefined || ((params.allow ?? []) as string[]).includes('update_contact'))
    ) {
      for (const f of ['firstName', 'lastName', 'phone']) all.fields.add(f);
    }
    if (action === 'save_row') all.tables.add(table(params.table));
    if (action === 'record_event') all.events.add(String(params.type));
    if (action === 'notify_team') all.events.add('team.notified');
  }
}

interface Traced {
  steps: Set<string>;
  all: Spread;
}

/**
 * The AI steps of `def`, and where AI words can come from, following them until nothing new.
 * shortcut: reads every automation each time; keep the answer between steps if a workspace
 * with hundreds of automations gets slow.
 */
function trace(ctx: Ctx, def: WorkflowDefinition): Traced {
  const all: Spread = { fields: new Set(), events: new Set(), tables: new Set() };
  const steps = new Set<string>();
  const automations = [
    { def, steps },
    ...liveDefinitions(ctx).map((w) => ({ def: w.definition, steps: new Set<string>() })),
  ];
  const size = () =>
    all.fields.size +
    all.events.size +
    all.tables.size +
    automations.reduce((n, a) => n + a.steps.size, 0);
  for (let before = -1; before !== size();) {
    before = size();
    for (const a of automations) follow(ctx, a.def, a.steps, all);
  }
  return { steps, all };
}

/** The layouts of the PDFs that could go with this email. */
function layoutsWith(
  ctx: Ctx,
  def: WorkflowDefinition,
  params: Record<string, unknown>,
): PdfLayout[] {
  if (params.attachPdfs !== true) return [];
  const ids = def.nodes.flatMap((n) => {
    const real = n.type === 'action' ? realAction(n) : null;
    return real?.action === 'make_pdf' ? [String(real.params.layoutId)] : [];
  });
  return [...new Set(ids)].flatMap((id) => {
    try {
      return [getPdfLayout(ctx, id)];
    } catch {
      return [];
    }
  });
}

/** The tags in what a sending step sends, or null when it isn't one or its email is gone. */
function sentTags(ctx: Ctx, def: WorkflowDefinition, node: ActionNode): string[] | null {
  const { action, params } = realAction(node);
  if (SENDERS[action] === undefined) return null;
  const tags = tagsIn(node.params);
  if (action !== 'send_email') return tags;
  const template = ctx.db
    .prepare('SELECT subject, body FROM email_templates WHERE id = ?')
    .get(params.templateId) as { subject: string; body: string } | undefined;
  return [
    ...tags,
    ...tagsIn(template && { ...template, body: expandSaved(ctx, template.body) }),
    ...tagsIn(layoutsWith(ctx, def, params)),
  ];
}

export interface ReviewedStep {
  nodeId: string;
  /** False when an owner chose to send without a look first. */
  waits: boolean;
}

/** The steps that would send words the AI wrote, for the editor to say so on them. */
export function aiReviewSteps(ctx: Ctx, definition: unknown): ReviewedStep[] {
  const parsed = definitionSchema.safeParse(definition);
  if (!parsed.success) return [];
  const def = parsed.data;
  const { steps, all } = trace(ctx, def);
  return def.nodes.flatMap((node) =>
    node.type === 'action' &&
    sentTags(ctx, def, node)?.some((t) => tagIsAi(t, def, steps, all)) === true
      ? [{ nodeId: node.id, waits: node.aiReview !== false }]
      : [],
  );
}

/** Whether the AI wrote this by itself: in an automation, or as a named agent nobody approved. */
const unread = (by: string | null | undefined) =>
  by === AI_TEXT || /^AI agent “.*”$/s.test(by ?? '');

/** Whether a contact's field was last written by the AI by itself. */
function fieldIsAi(ctx: Ctx, contactId: string, field: string): boolean {
  const last = ctx.db
    .prepare(
      `SELECT changed_by, changed_by_name FROM record_changes
       WHERE record_type = 'contact' AND record_id = ? AND field = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(contactId, field) as { changed_by: string; changed_by_name: string } | undefined;
  if (last !== undefined) return last.changed_by === 'ai' && unread(last.changed_by_name);
  // Never changed since it was added: then it matters who added the contact.
  return unread(
    ctx.db.prepare('SELECT made_by_ai FROM contacts WHERE id = ?').pluck().get(contactId) as
      string | null,
  );
}

/** Whether a step makes or passes on words the AI wrote, for this contact. */
export function carriesAiText(
  ctx: Ctx,
  def: WorkflowDefinition,
  node: ActionNode,
  contactId: string,
): boolean {
  const traced = trace(ctx, def);
  if (!traced.steps.has(node.id)) return false;
  const { action } = realAction(node);
  return (
    WRITERS.has(action) ||
    action === 'find_row' ||
    aiTags(ctx, def, traced, tagsIn(node.params), contactId).length > 0
  );
}

/** The tags among `tags` that hold words the AI wrote, for this contact. */
function aiTags(
  ctx: Ctx,
  def: WorkflowDefinition,
  { steps, all }: Traced,
  tags: string[],
  contactId: string,
): string[] {
  return [...new Set(tags)].filter((tag) =>
    /^(steps|trigger)\./.test(tag)
      ? tagIsAi(tag, def, steps, all)
      : (FIELD_PARTS[tag] ?? [tag]).some((f) => fieldIsAi(ctx, contactId, f)),
  );
}

export interface Review {
  question: string;
  /** The message as the customer would get it. */
  preview: string;
}

/**
 * What a person should read before this step runs, or null when it can go ahead: it sends
 * nothing the AI wrote, an owner switched the check off, or every AI word in it was already
 * shown in an approval someone said yes to earlier in this run.
 */
export function reviewFor(
  ctx: Ctx,
  def: WorkflowDefinition,
  node: ActionNode,
  run: { enrollmentId: string; contactId: string; values: Record<string, string> },
): Review | null {
  if (node.aiReview === false) return null;
  const tags = sentTags(ctx, def, node);
  if (tags === null) return null;
  const written = aiTags(ctx, def, trace(ctx, def), tags, run.contactId)
    .map((t) => (run.values[t] ?? '').trim())
    .filter((v) => v !== '');
  // Inside a repeat the words come as {{item}}, which is checked through the list itself.
  if (written.length === 0) return null;
  const seen = approvedQuestions(ctx, run.enrollmentId);
  if (written.every((w) => seen.some((q) => q.includes(w)))) return null;
  const { action } = realAction(node);
  const c = getContact(ctx, run.contactId);
  const name = [c.firstName, c.lastName].filter((x) => x !== null).join(' ');
  const who = name === '' ? (c.email ?? c.phone) : name;
  return {
    question: `The AI wrote part of this ${SENDERS[action] ?? 'message'} to ${who ?? 'this contact'}. Is it OK to send?`,
    preview: previewOf(ctx, def, node, run),
  };
}

/** The questions people said yes to earlier in this run, as they were shown. */
function approvedQuestions(ctx: Ctx, enrollmentId: string): string[] {
  return ctx.db
    .prepare(
      `SELECT json_extract(asked.detail, '$.question') FROM enrollment_steps yes
       JOIN enrollment_steps asked ON asked.id = (SELECT max(a.id) FROM enrollment_steps a
         WHERE a.enrollment_id = yes.enrollment_id AND a.node_id = yes.node_id
           AND a.outcome = 'awaiting_approval' AND a.id < yes.id)
       WHERE yes.enrollment_id = ? AND yes.outcome = 'approved'`,
    )
    .pluck()
    .all(enrollmentId) as string[];
}

function previewOf(
  ctx: Ctx,
  def: WorkflowDefinition,
  node: ActionNode,
  run: { enrollmentId: string; contactId: string; values: Record<string, string> },
): string {
  const { action, params } = realAction(node);
  const repeats = node.action === 'for_each';
  const values = repeats ? { ...run.values, item: '(each item)', itemNumber: '1' } : run.values;
  const list = repeats
    ? `Once for each of:\n${fillFields(typeof node.params?.list === 'string' ? node.params.list : '', run.values)}\n\n`
    : '';
  if (action !== 'send_email') {
    const filled = fillAsIs(params, values) as { text?: string; question?: string };
    return `${list}${filled.text ?? filled.question ?? ''}`;
  }
  const template = getTemplate(ctx, String(params.templateId));
  const subjects = (params.bestOf as string[] | undefined) ?? [
    (params.subject as string | undefined) ?? template.subject,
  ];
  const content = emailContent(
    ctx,
    { subject: subjects.join(' / '), body: template.body },
    getContact(ctx, run.contactId),
    getSettings(ctx)?.businessName ?? '',
    runRecord(ctx, run.enrollmentId),
    false,
  );
  const pdfs = layoutsWith(ctx, def, params).map((l) => {
    const words = fillLayout(l, run.values);
    return `\n\nIn the attached PDF “${l.name}”:\n${words.heading}\n${words.body}\n${words.footer}`;
  });
  return `${list}Subject: ${content.subject}\n\n${renderBody(content.source).text}${pdfs.join('')}`;
}

const switchedOff = (def: WorkflowDefinition): string[] =>
  def.nodes.filter((n) => n.type === 'action' && n.aiReview === false).map((n) => n.id);

/** Only an owner may let a step send AI words unread; a step already set that way may stay. */
export function assertReviewKept(
  ctx: Ctx,
  next: WorkflowDefinition,
  before: WorkflowDefinition | null,
): void {
  const already = new Set(before === null ? [] : switchedOff(before));
  if (switchedOff(next).every((id) => already.has(id))) return;
  const role =
    ctx.actor?.kind === 'user'
      ? (ctx.db.prepare('SELECT role FROM users WHERE id = ?').pluck().get(ctx.actor.id) as string)
      : null;
  if (role !== 'owner') {
    throw new SamError(
      'FORBIDDEN',
      'Only an owner can let a step send words the AI wrote without a person reading them first',
    );
  }
}

/** A copy whose AI messages all wait for an OK, for copies and files from elsewhere. */
export const withReview = (def: WorkflowDefinition): WorkflowDefinition => ({
  ...def,
  nodes: def.nodes.map((n) => {
    if (n.type !== 'action') return n;
    const { aiReview: _off, ...rest } = n;
    return rest;
  }),
});
