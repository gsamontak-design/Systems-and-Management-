import { z } from 'zod';
import { SamError, isSamError } from '../errors.js';
import { getSubscription, subscribe } from '../channels/consent.js';
import { escapeHtml } from '../channels/templates.js';
import { createContact, findContactByEmail, updateContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { normalizeEmail } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent, type SamEvent } from '../events/events.js';
import { signUpFromForm } from '../marketing/gatherings.js';
import { requestOptIn } from './optIn.js';

/**
 * Website forms: built in SAM, pasted onto any website, and answered through the relay.
 * Each form has one email field (so every answer becomes a contact), any other fields,
 * and optionally a consent box for marketing email.
 */
export const FORM_FIELD_TYPES = [
  'email',
  'text',
  'textarea',
  'phone',
  'number',
  'date',
  'select',
  'checkbox',
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

const CONTACT_TARGETS = ['email', 'firstName', 'lastName', 'phone'] as const;

const fieldSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'must be lower_snake_case'),
    label: z.string().trim().min(1).max(200),
    type: z.enum(FORM_FIELD_TYPES),
    required: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(100)).min(1).max(50).optional(),
    /** Saves the answer on the contact: "firstName", "phone", "custom.shoe_size"... */
    saveTo: z
      .union([z.enum(CONTACT_TARGETS), z.string().regex(/^custom\.[a-z][a-z0-9_]{0,62}$/)])
      .optional(),
    /** Asked only when an earlier pick-list or tick box has this answer ("yes" or "no" for a box). */
    showIf: z
      .object({ field: z.string(), is: z.string().min(1).max(100) })
      .strict()
      .optional(),
  })
  .strict();
export type FormField = z.infer<typeof fieldSchema>;

/** Shows the form as a pop-up on the business's own website (see popups.ts). */
const popupSchema = z
  .object({
    title: z.string().trim().min(1).max(100),
    /** After some seconds, when scrolled down this far (%), or when the visitor is leaving. */
    when: z.enum(['seconds', 'scroll', 'leaving']),
    amount: z.number().int().min(0).max(600),
    /** Days before someone who closed or answered it sees it again. */
    againAfterDays: z.number().int().min(1).max(365),
  })
  .strict()
  .refine((p) => p.when !== 'scroll' || (p.amount >= 1 && p.amount <= 100), {
    path: ['amount'],
    error: 'must be 1 to 100 percent',
  });
export type FormPopup = z.infer<typeof popupSchema>;

const formSchema = z
  .object({
    /** Becomes part of the form's web address, e.g. "newsletter". */
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'use lowercase letters, digits, - or _'),
    name: z.string().trim().min(1).max(100),
    fields: z.array(fieldSchema).min(1).max(30),
    /** Shows a "Yes, send me emails" box; ticking it records consent for email marketing. */
    consentLabel: z.string().trim().min(1).max(300).optional(),
    /** Double opt-in: ticking the box sends a confirmation email; only the click subscribes. */
    doubleOptIn: z.boolean().optional(),
    submitLabel: z.string().trim().min(1).max(50).optional(),
    thankYou: z.string().trim().min(1).max(500).optional(),
    popup: popupSchema.nullable().optional(),
  })
  .strict();
export type FormInput = z.input<typeof formSchema>;

export interface Form {
  id: string;
  name: string;
  fields: FormField[];
  consentLabel: string | null;
  doubleOptIn: boolean;
  submitLabel: string;
  thankYou: string;
  popup: FormPopup | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

interface FormRow {
  id: string;
  name: string;
  definition: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

function fromRow(r: FormRow): Form {
  const d = formSchema.parse({ id: r.id, ...(JSON.parse(r.definition) as object) });
  return {
    id: d.id,
    name: d.name,
    fields: d.fields,
    consentLabel: d.consentLabel ?? null,
    doubleOptIn: d.doubleOptIn ?? false,
    submitLabel: d.submitLabel ?? 'Send',
    thankYou: d.thankYou ?? 'Thank you! We got your details.',
    popup: d.popup ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

/** Checks a form makes sense as a whole, and returns every problem found. */
function checkForm(ctx: Ctx, form: z.infer<typeof formSchema>): void {
  const problems: string[] = [];
  const keys = new Set<string>();
  const targets = new Set<string>();
  const customs = new Map(listCustomFields(ctx, 'contact').map((d) => [d.key, d]));
  for (const [i, f] of form.fields.entries()) {
    if (f.showIf !== undefined) {
      const { field, is } = f.showIf;
      const parent = form.fields.slice(0, i).find((p) => p.key === field);
      const answers = parent?.type === 'checkbox' ? ['yes', 'no'] : (parent?.options ?? []);
      if (parent === undefined || (parent.type !== 'select' && parent.type !== 'checkbox')) {
        problems.push(`field "${f.key}" must depend on an earlier pick-list or tick box`);
      } else if (!answers.includes(is)) {
        problems.push(`field "${f.key}" waits for "${is}", which is not an answer to "${field}"`);
      }
      if (f.saveTo === 'email') problems.push('the email question must always be shown');
    }
    if (keys.has(f.key)) problems.push(`field "${f.key}" is used twice`);
    keys.add(f.key);
    if (f.type === 'select' && f.options === undefined) {
      problems.push(`field "${f.key}" needs options to pick from`);
    }
    if (f.type !== 'select' && f.options !== undefined) {
      problems.push(`field "${f.key}" has options but isn't a pick-list`);
    }
    if (f.saveTo === undefined) continue;
    if (targets.has(f.saveTo)) problems.push(`two fields save to ${f.saveTo}`);
    targets.add(f.saveTo);
    if (f.saveTo === 'email' && f.type !== 'email') {
      problems.push(`field "${f.key}" saves to email but isn't an email field`);
    }
    if (f.saveTo.startsWith('custom.') && !customs.has(f.saveTo.slice(7))) {
      problems.push(`field "${f.key}" saves to unknown custom field ${f.saveTo.slice(7)}`);
    }
    if (f.saveTo.startsWith('custom.') && customs.get(f.saveTo.slice(7))?.formula != null) {
      problems.push(`field "${f.key}" saves to a calculated field, which fills itself in`);
    }
  }
  const email = form.fields.filter((f) => f.saveTo === 'email');
  if (email.length !== 1 || email[0]?.required !== true) {
    problems.push('a form needs exactly one required email field that saves to email');
  }
  if (problems.length > 0) {
    throw new SamError('VALIDATION', `Invalid form: ${problems.join('; ')}`, {
      details: { issues: problems.map((message) => ({ path: 'fields', message })) },
    });
  }
}

export function getForm(ctx: Ctx, id: string): Form {
  const row = ctx.db.prepare('SELECT * FROM forms WHERE id = ?').get(id) as FormRow | undefined;
  if (row === undefined) throw notFound('Form', id);
  return fromRow(row);
}

export function findForm(ctx: Ctx, id: string): Form | null {
  const row = ctx.db.prepare('SELECT * FROM forms WHERE id = ?').get(id) as FormRow | undefined;
  return row === undefined ? null : fromRow(row);
}

export function listForms(ctx: Ctx, options: { includeArchived?: boolean } = {}): Form[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM forms ${options.includeArchived === true ? '' : 'WHERE archived_at IS NULL'} ORDER BY name`,
    )
    .all() as FormRow[];
  return rows.map(fromRow);
}

/** Everything but the id, which is stored in its own column. */
const definitionOf = (v: z.infer<typeof formSchema>) => JSON.stringify({ ...v, id: undefined });

export function createForm(ctx: Ctx, input: FormInput): Form {
  const v = parseInput(formSchema, input, 'form');
  checkForm(ctx, v);
  if (findForm(ctx, v.id) !== null) {
    throw new SamError('CONFLICT', `A form with the address "${v.id}" already exists`);
  }
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      'INSERT INTO forms (id, name, definition, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(v.id, v.name, definitionOf(v), at, at);
  return getForm(ctx, v.id);
}

/** Changes a form. Its address (id) stays the same, so pages it's pasted on keep working. */
export function updateForm(ctx: Ctx, id: string, patch: Partial<Omit<FormInput, 'id'>>): Form {
  const current = getForm(ctx, id);
  const v = parseInput(
    formSchema,
    {
      id,
      name: current.name,
      fields: current.fields,
      ...(current.consentLabel === null ? {} : { consentLabel: current.consentLabel }),
      ...(current.doubleOptIn ? { doubleOptIn: true } : {}),
      submitLabel: current.submitLabel,
      thankYou: current.thankYou,
      popup: current.popup,
      ...patch,
    },
    'form',
  );
  checkForm(ctx, v);
  ctx.db
    .prepare('UPDATE forms SET name = ?, definition = ?, updated_at = ? WHERE id = ?')
    .run(v.name, definitionOf(v), timestamp(ctx), id);
  return getForm(ctx, id);
}

export function setFormArchived(ctx: Ctx, id: string, archived: boolean): Form {
  getForm(ctx, id);
  ctx.db
    .prepare('UPDATE forms SET archived_at = ?, updated_at = ? WHERE id = ?')
    .run(archived ? timestamp(ctx) : null, timestamp(ctx), id);
  return getForm(ctx, id);
}

const INPUT_TYPES: Record<FormFieldType, string> = {
  email: 'email',
  text: 'text',
  textarea: 'text',
  phone: 'tel',
  number: 'number',
  date: 'date',
  select: 'text',
  checkbox: 'checkbox',
};

/**
 * Shows and hides the questions that depend on an earlier answer; a hidden question is not
 * sent and not required. Without scripts every question shows and those are optional.
 * Twin of FORM_LOGIC in relay/src/formLogic.ts.
 */
const FORM_LOGIC =
  `<script>(function(f){if(!f)return;var r=f.querySelectorAll('[data-sam-if]');` +
  `function u(){for(var i=0;i<r.length;i++){var p=f.querySelector('[name="'+r[i].getAttribute('data-sam-if')+'"]');` +
  `var v=!p||p.disabled?null:p.type==='checkbox'?(p.checked?'yes':'no'):p.value;` +
  `var on=v===r[i].getAttribute('data-sam-is');r[i].style.display=on?'':'none';` +
  `var e=r[i].querySelector('input,select,textarea');e.disabled=!on;e.required=on&&e.hasAttribute('data-sam-required')}}` +
  `f.addEventListener('change',u);window.addEventListener('pageshow',u);u()})(document.currentScript.previousElementSibling)</script>`;

/**
 * The HTML to paste on a website. Plain HTML that works without scripts; every text is
 * escaped. `publicBaseUrl` is SAM's public address (the relay's site address). Landing pages
 * leave out the script: the relay adds its own.
 */
export function formEmbedHtml(
  form: Form,
  publicBaseUrl: string,
  options: { script?: boolean } = {},
): string {
  const action = `${publicBaseUrl.replace(/\/+$/, '')}/f/${form.id}`;
  const id = (key: string) => `sam-${form.id}-${key}`;
  const rows = form.fields.map((f) => {
    const req =
      f.required !== true ? '' : f.showIf === undefined ? ' required' : ' data-sam-required';
    const p =
      f.showIf === undefined
        ? '<p>'
        : `<p data-sam-if="${f.showIf.field}" data-sam-is="${escapeHtml(f.showIf.is)}">`;
    const label = `<label for="${id(f.key)}">${escapeHtml(f.label)}${f.required === true ? ' *' : ''}</label>`;
    if (f.type === 'textarea') {
      return `${p}${label}<br><textarea id="${id(f.key)}" name="${f.key}" rows="4" maxlength="5000"${req}></textarea></p>`;
    }
    if (f.type === 'select') {
      const opts = (f.options ?? [])
        .map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`)
        .join('');
      return `${p}${label}<br><select id="${id(f.key)}" name="${f.key}"${req}><option value="">Choose…</option>${opts}</select></p>`;
    }
    if (f.type === 'checkbox') {
      return `${p}<input type="checkbox" id="${id(f.key)}" name="${f.key}" value="yes"${req}> ${label}</p>`;
    }
    return `${p}${label}<br><input type="${INPUT_TYPES[f.type]}" id="${id(f.key)}" name="${f.key}" maxlength="500"${req}></p>`;
  });
  if (form.consentLabel !== null) {
    rows.push(
      `<p><input type="checkbox" id="${id('consent')}" name="_consent" value="yes"> <label for="${id('consent')}">${escapeHtml(form.consentLabel)}</label></p>`,
    );
  }
  return [
    `<form method="post" action="${escapeHtml(action)}" accept-charset="utf-8">`,
    ...rows,
    // Hidden from people; bots fill it in, and those entries are dropped.
    `<p style="position:absolute;left:-9999px" aria-hidden="true"><input type="text" name="_hp" tabindex="-1" autocomplete="off"></p>`,
    `<p><button type="submit">${escapeHtml(form.submitLabel)}</button></p>`,
    '</form>',
    ...(options.script !== false && form.fields.some((f) => f.showIf !== undefined)
      ? [FORM_LOGIC]
      : []),
  ].join('\n');
}

const TRUE = new Set(['yes', 'on', 'true', '1']);

/** The landing page and campaign (utm_ tags) a form was sent from, when the relay adds them. */
function origin(raw: Record<string, string>): {
  page?: string;
  pageTest?: string;
  pageVersion?: string;
  utm?: Record<string, string>;
} {
  const page = raw._page?.trim() ?? '';
  const utm: Record<string, string> = {};
  for (const k of ['source', 'medium', 'campaign', 'term', 'content']) {
    const v = raw[`_utm_${k}`]?.trim().toLowerCase().slice(0, 100) ?? '';
    if (v !== '') utm[k] = v;
  }
  const test = /^([0-9A-Z]{26}):([ab])$/.exec(raw._variant ?? '');
  return {
    ...(/^[a-z0-9-]{1,80}$/.test(page) ? { page } : {}),
    ...(test === null ? {} : { pageTest: test[1] ?? '', pageVersion: test[2] ?? '' }),
    ...(Object.keys(utm).length === 0 ? {} : { utm }),
  };
}

/** Keys of the questions that are shown, given the answers so far. */
export function shownFields(
  fields: readonly Pick<FormField, 'key' | 'showIf'>[],
  answerOf: (key: string) => string | null,
): Set<string> {
  const shown = new Set<string>();
  for (const { key, showIf } of fields) {
    if (showIf === undefined || (shown.has(showIf.field) && answerOf(showIf.field) === showIf.is))
      shown.add(key);
  }
  return shown;
}

/** Turns one typed answer into a clean value, or explains what's wrong with it. */
function cleanAnswer(
  f: FormField,
  raw: string,
): { value: string | number | boolean } | { error: string } {
  const text = raw.trim();
  switch (f.type) {
    case 'email': {
      const email = normalizeEmail(text);
      return email === null ? { error: 'is not an email address' } : { value: email };
    }
    case 'number': {
      const n = Number(text);
      return text === '' || !Number.isFinite(n) ? { error: 'is not a number' } : { value: n };
    }
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(text) ? { value: text } : { error: 'is not a date' };
    case 'select':
      return f.options?.includes(text) === true
        ? { value: text }
        : { error: 'is not one of the choices' };
    case 'checkbox':
      return { value: TRUE.has(text.toLowerCase()) };
    default:
      return { value: text.slice(0, 5000) };
  }
}

/**
 * Saves one answer to a form: checks it against the form, finds or creates the contact,
 * fills in their details (without overwriting what's already known), records consent if
 * the box was ticked, and adds "form.submitted" to their timeline. Safe to repeat with the
 * same key.
 */
export function submitForm(
  ctx: Ctx,
  formId: string,
  raw: Record<string, string>,
  options: { key: string; at?: Date },
): SamEvent {
  const form = getForm(ctx, formId);
  if (form.archivedAt !== null)
    throw new SamError('VALIDATION', `The form "${form.name}" is switched off`);
  const problems: string[] = [];
  const values = new Map<FormField, string | number | boolean>();
  const types = new Map(form.fields.map((f) => [f.key, f.type]));
  const shown = shownFields(form.fields, (key) => {
    const answer = (raw[key] ?? '').trim();
    if (types.get(key) !== 'checkbox') return answer;
    return TRUE.has(answer.toLowerCase()) ? 'yes' : 'no';
  });
  for (const f of form.fields) {
    // A question that wasn't asked can't be required, and an answer to it doesn't count.
    if (!shown.has(f.key)) continue;
    const given = raw[f.key];
    if (given === undefined || given.trim() === '') {
      if (f.required === true) problems.push(`${f.label} is required`);
      continue;
    }
    const clean = cleanAnswer(f, given);
    if ('error' in clean) problems.push(`${f.label} ${clean.error}`);
    else values.set(f, clean.value);
  }
  if (problems.length > 0) {
    throw new SamError('VALIDATION', `Form answer not saved: ${problems.join('; ')}`);
  }
  const contactFields: Record<string, string> = {};
  const custom: Record<string, string | number | boolean> = {};
  const answers: Record<string, string | number | boolean> = {};
  for (const [f, value] of values) {
    if (f.saveTo === undefined) answers[f.key] = value;
    else if (f.saveTo.startsWith('custom.')) custom[f.saveTo.slice(7)] = value;
    else contactFields[f.saveTo] = String(value);
  }
  const consent = form.consentLabel !== null && TRUE.has((raw._consent ?? '').trim().toLowerCase());
  let awaitingConfirmation = false;
  const key = `form:${options.key}`;
  return ctx.db.transaction(() => {
    const already = ctx.db.prepare('SELECT 1 FROM events WHERE idempotency_key = ?').get(key);
    const email = contactFields.email ?? '';
    const contact =
      findContactByEmail(ctx, email) ??
      createContact(ctx, { email, source: `form:${form.id}` }, { arrival: true });
    if (already === undefined) {
      // Fill in what we didn't know; never overwrite details the business already has.
      const patch: Record<string, string> = {};
      for (const k of ['firstName', 'lastName', 'phone'] as const) {
        const v = contactFields[k];
        if (v !== undefined && contact[k] === null) patch[k] = v;
      }
      const newCustom = Object.fromEntries(
        Object.entries(custom).filter(([k]) => contact.custom[k] === undefined),
      );
      try {
        updateContact(ctx, contact.id, { ...patch, custom: newCustom });
      } catch (error) {
        // A detail that doesn't fit (an odd phone number) is kept with the answers instead.
        if (!isSamError(error, 'VALIDATION')) throw error;
        Object.assign(answers, patch, newCustom);
      }
      if (
        consent &&
        form.doubleOptIn &&
        getSubscription(ctx, contact.id, 'email')?.status !== 'subscribed'
      ) {
        requestOptIn(ctx, contact.id, form.id);
        awaitingConfirmation = true;
      } else if (consent) {
        subscribe(ctx, contact.id, {
          channel: 'email',
          basis: 'consent',
          source: `form:${form.id}`,
        });
      }
      signUpFromForm(ctx, form.id, contact.id, options.at ?? ctx.now());
    }
    return recordEvent(ctx, {
      type: 'form.submitted',
      contactId: contact.id,
      source: 'api',
      properties: {
        form: form.id,
        formName: form.name,
        answers,
        consent,
        ...(awaitingConfirmation ? { awaitingConfirmation } : {}),
        ...origin(raw),
      },
      ...(options.at === undefined ? {} : { occurredAt: options.at.toISOString() }),
      idempotencyKey: key,
    });
  })();
}
