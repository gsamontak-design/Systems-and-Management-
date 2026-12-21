import type { Ctx } from '../crm/context.js';
import { getContact } from '../crm/contacts.js';
import { fieldValues, fillFields } from '../channels/templates.js';
import { getSettings } from '../settings/settings.js';

/**
 * The values a step can use in its text, as {{name}} tags:
 *   - the contact's fields: {{firstName}}, {{email}}, {{custom.plan}} ...
 *   - what started the run: {{trigger.answers.question}} for a form, {{trigger.url}} ...
 *   - what earlier steps made: {{steps.summary.text}}, {{steps.sort.category}} ...
 * Values are plain text. An AI step's answer is only ever used as text, never as an
 * instruction, so a customer's message can't make an automation do something else.
 */
const MAX_VALUE = 4000;
/** What a step made may be longer, such as the text of a web page. */
const MAX_STEP_VALUE = 20_000;
/** A list of records is kept whole as JSON (for "Repeat for each item") or not at all. */
const MAX_LIST_JSON = 40_000;
const MAX_DEPTH = 4;

/** Turns nested data into flat "a.b.c" text values. */
export function flattenValues(
  data: unknown,
  prefix: string,
  out: Record<string, string> = {},
  depth = 0,
): Record<string, string> {
  if (data === null || data === undefined) return out;
  const max = prefix.startsWith('steps.') ? MAX_STEP_VALUE : MAX_VALUE;
  if (typeof data === 'object' && depth < MAX_DEPTH) {
    if (Array.isArray(data) && data.every((x) => typeof x !== 'object' || x === null)) {
      out[prefix] = data.map(String).join(', ').slice(0, max);
      return out;
    }
    if (Array.isArray(data)) {
      const json = JSON.stringify(data);
      if (json.length <= MAX_LIST_JSON) out[prefix] = json;
    }
    for (const [k, v] of Object.entries(data)) {
      if (/^[a-zA-Z0-9_]+$/.test(k)) flattenValues(v, `${prefix}.${k}`, out, depth + 1);
    }
    return out;
  }
  const text =
    typeof data === 'string'
      ? data
      : typeof data === 'number' || typeof data === 'boolean'
        ? String(data)
        : JSON.stringify(data);
  out[prefix] = text.slice(0, max);
  return out;
}

/** Everything a step in this run can use: contact fields, the trigger, and earlier steps. */
export function runValues(
  ctx: Ctx,
  enrollmentId: string,
  contactId: string,
): Record<string, string> {
  const values = fieldValues(ctx, getContact(ctx, contactId), getSettings(ctx)?.businessName ?? '');
  const trigger = ctx.db
    .prepare(
      `SELECT ev.type, ev.properties FROM enrollments en JOIN events ev ON ev.id = en.trigger_event_id
       WHERE en.id = ?`,
    )
    .get(enrollmentId) as { type: string; properties: string } | undefined;
  if (trigger !== undefined) {
    values['trigger.type'] = trigger.type;
    flattenValues(JSON.parse(trigger.properties), 'trigger', values);
  }
  const steps = ctx.db
    .prepare(
      `SELECT node_id, detail FROM enrollment_steps
       WHERE enrollment_id = ? AND outcome IN ('done', 'failed_path') AND node_id IS NOT NULL ORDER BY id`,
    )
    .all(enrollmentId) as { node_id: string; detail: string }[];
  for (const s of steps) {
    const { action: _action, ...made } = JSON.parse(s.detail) as Record<string, unknown>;
    flattenValues(made, `steps.${s.node_id}`, values);
  }
  return values;
}

/** The values for a step: from the run when there is one, otherwise just the contact's. */
export function stepValues(ac: {
  ctx: Ctx;
  contactId: string;
  values?: Record<string, string> | undefined;
}): Record<string, string> {
  return (
    ac.values ??
    fieldValues(ac.ctx, getContact(ac.ctx, ac.contactId), getSettings(ac.ctx)?.businessName ?? '')
  );
}

/** Fills {{tags}} in every text inside a value (objects and lists included). */
export function fillDeep(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') return fillFields(value, values);
  if (Array.isArray(value)) return value.map((v) => fillDeep(v, values));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillDeep(v, values)]));
  }
  return value;
}
