import { SamError, isSamError } from '../errors.js';
import { flagMissingDetails } from '../crm/arrivals.js';
import { createContact, findContactByEmail, type Contact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { unsubscribe } from '../channels/consent.js';
import { recordEvent, type SamEvent } from '../events/events.js';
import { findForm, submitForm } from '../forms/forms.js';
import { findLeadForm, receiveGoogleLead } from '../marketing/leadForms.js';
import { linkVisitor } from '../marketing/websiteVisits.js';
import { hitKey, recordRobot, robotReason } from './robots.js';
import { verifyInboundWebhook } from '../security/inboundWebhooks.js';
import { verifyTrackingToken, type TrackingPayload } from '../security/tracking.js';

/**
 * Things that arrive from outside (email opens and clicks, unsubscribes, website forms and
 * webhooks), whether straight to this computer or collected from the relay. Both paths use
 * these functions, so the result is the same either way.
 */

export interface ContactTraits {
  firstName?: string | undefined;
  lastName?: string | undefined;
  phone?: string | undefined;
}

/** Finds the contact for an email, creating one if it's new (like any CRM's "identify"). */
export function contactForEmail(
  ctx: Ctx,
  email: string,
  traits: ContactTraits = {},
  source = 'api',
): Contact {
  const existing = findContactByEmail(ctx, email);
  if (existing !== null) return existing;
  const clean = Object.fromEntries(
    Object.entries(traits).filter(([, v]) => typeof v === 'string' && v.trim() !== ''),
  );
  // A new lead from outside goes to its territory's owner, or whoever's turn it is.
  return ctx.db.transaction(() => {
    const contact = createContact(ctx, { email, source, ...clean }, { arrival: true });
    flagMissingDetails(ctx, contact.id);
    return contact;
  })();
}

/**
 * The first open or first click of a one-to-one email (one a person sent, not a campaign
 * or automation, which send with a "wf:" key) is recorded once more as
 * `email.first_opened` / `email.first_clicked`, so the contact's owner is told.
 */
function firstReaction(
  ctx: Ctx,
  payload: { contactId: string; messageId: string },
  kind: 'opened' | 'clicked',
  when: Date,
): void {
  const message = ctx.db
    .prepare(
      `SELECT subject FROM messages WHERE id = ? AND channel = 'email'
         AND (idempotency_key IS NULL OR idempotency_key NOT LIKE 'wf:%')`,
    )
    .get(payload.messageId) as { subject: string | null } | undefined;
  if (message === undefined) return;
  recordEvent(ctx, {
    type: `email.first_${kind}`,
    contactId: payload.contactId,
    source: 'tracking',
    occurredAt: when.toISOString(),
    properties: { messageId: payload.messageId, subject: message.subject },
    idempotencyKey: `first-${kind}:${payload.messageId}`,
  });
}

/**
 * Records an open, click or unsubscribe from a signed tracking code. Opens and clicks in
 * the same minute count once. Codes for contacts that were deleted are ignored. `agent` is
 * what the program asking calls itself, to keep robots apart (see robots.ts).
 * Returns the checked payload, or null if the code is not genuine.
 */
export function recordTrackingHit(
  ctx: Ctx,
  token: string,
  at?: Date,
  agent?: string | null,
): TrackingPayload | null {
  const payload = verifyTrackingToken(ctx, token);
  // Survey, booking, quote and confirm links have their own pages and never count as a hit.
  if (
    payload === null ||
    payload.kind === 'survey' ||
    payload.kind === 'booking' ||
    payload.kind === 'quote' ||
    payload.kind === 'confirm' ||
    payload.kind === 'card' ||
    payload.kind === 'ask'
  ) {
    return null;
  }
  const when = at ?? ctx.now();
  try {
    const robot = payload.kind === 'unsubscribe' ? null : robotReason(ctx, payload, when, agent);
    if (payload.kind !== 'unsubscribe' && robot !== null) {
      recordRobot(ctx, payload, when, robot);
    } else if (payload.kind === 'open') {
      recordEvent(ctx, {
        type: 'email.opened',
        contactId: payload.contactId,
        source: 'tracking',
        occurredAt: when.toISOString(),
        properties: { messageId: payload.messageId },
        idempotencyKey: hitKey(payload, when),
      });
      firstReaction(ctx, payload, 'opened', when);
    } else if (payload.kind === 'click') {
      recordEvent(ctx, {
        type: 'email.clicked',
        contactId: payload.contactId,
        source: 'tracking',
        occurredAt: when.toISOString(),
        properties: { messageId: payload.messageId, url: payload.url },
        idempotencyKey: hitKey(payload, when),
      });
      firstReaction(ctx, payload, 'clicked', when);
    } else {
      unsubscribe(
        ctx,
        payload.contactId,
        'email',
        `unsubscribe link (message ${payload.messageId})`,
        payload.messageId,
      );
    }
  } catch (error) {
    // A deleted contact gets no more email anyway.
    if (!isSamError(error, 'NOT_FOUND')) throw error;
  }
  return payload;
}

/**
 * Records a signed webhook delivery as an event. The payload needs an "email" or a
 * "contactId"; everything else becomes the event's properties.
 */
export function receiveWebhook(
  ctx: Ctx,
  input: {
    hookId: string;
    body: string | Buffer;
    signature: string | undefined;
    delivery?: string | undefined;
    at?: Date | undefined;
    /** Used when the sender gave no delivery id, so a retry is still recorded once. */
    fallbackKey?: string | undefined;
  },
): SamEvent {
  // Google's lead forms sign nothing: they carry their key inside (see leadForms.ts).
  const leadForm = findLeadForm(ctx, input.hookId);
  if (leadForm !== null) return receiveGoogleLead(ctx, leadForm, input.body, input.at);
  const hook = verifyInboundWebhook(ctx, input.hookId, input.body, input.signature);
  let payload: unknown;
  try {
    payload = JSON.parse(input.body.toString());
  } catch {
    payload = null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new SamError('VALIDATION', 'The webhook body must be a JSON object');
  }
  // An easy webhook is filled in by hand elsewhere, so names of boxes are read as forms' are.
  const fields = payload as Record<string, unknown>;
  const { traits, rest } =
    hook.easyHeader === null ? { traits: {}, rest: fields } : byAlias(fields);
  const { email, contactId, ...properties } = rest;
  if (typeof email !== 'string' && typeof contactId !== 'string') {
    throw new SamError('VALIDATION', 'The payload needs an "email" or "contactId"');
  }
  const key =
    input.delivery !== undefined && input.delivery !== ''
      ? `hook:${hook.id}:${input.delivery}`
      : input.fallbackKey;
  return ctx.db.transaction(() =>
    recordEvent(ctx, {
      type: hook.eventType,
      contactId:
        typeof contactId === 'string'
          ? contactId
          : contactWithTraits(ctx, email as string, traits).id,
      source: 'api',
      properties: { ...properties, webhookId: hook.id },
      ...(input.at === undefined ? {} : { occurredAt: input.at.toISOString() }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    }),
  )();
}

/** Field names forms commonly use for the contact's own details. */
const FIELD_ALIASES: Record<string, keyof ContactTraits | 'email'> = {
  email: 'email',
  email_address: 'email',
  firstname: 'firstName',
  first_name: 'firstName',
  lastname: 'lastName',
  last_name: 'lastName',
  phone: 'phone',
  phone_number: 'phone',
  mobile: 'phone',
};
const aliasOf = (name: string) => FIELD_ALIASES[name.toLowerCase().replace(/[\s-]/g, '_')];

/** The person's own details, found by the usual names, and everything else as it came. */
function byAlias(fields: Record<string, unknown>): {
  traits: ContactTraits;
  rest: Record<string, unknown>;
} {
  const traits: ContactTraits = {};
  const rest: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    const alias = aliasOf(name);
    if (alias === 'email') rest.email = value;
    else if (alias !== undefined) {
      if (typeof value === 'string' || typeof value === 'number') {
        traits[alias] = String(value).trim();
      }
    } else rest[name] = value;
  }
  return { traits, rest };
}

/** A badly typed phone number shouldn't lose the whole entry. */
function contactWithTraits(
  ctx: Ctx,
  email: string,
  traits: ContactTraits,
  source?: string,
): Contact {
  try {
    return contactForEmail(ctx, email, traits, source);
  } catch (error) {
    if (!isSamError(error, 'VALIDATION')) throw error;
    return contactForEmail(ctx, email, {}, source);
  }
}

/**
 * Records a website form entry. Forms built in SAM go through submitForm. Any other form
 * (one the business wrote itself): finds or creates the contact from the email field and adds
 * "form.submitted" to their timeline with the other answers. Entries without a valid email
 * are kept on an anonymous visitor so nothing is lost.
 */
export function receiveFormSubmission(
  ctx: Ctx,
  input: {
    formId: string;
    fields: Record<string, string>;
    at?: Date;
    key: string;
    /** A person looked at the entry and wants it in, even if something is wrong with it. */
    accept?: boolean;
  },
): SamEvent {
  // A form built in SAM: checked against its fields, with consent and contact details.
  if (findForm(ctx, input.formId) !== null) {
    return submitForm(ctx, input.formId, input.fields, {
      key: input.key,
      ...(input.at === undefined ? {} : { at: input.at }),
      ...(input.accept === true ? { accept: true } : {}),
    });
  }
  const traits: ContactTraits = {};
  let email: string | null = null;
  const answers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.fields)) {
    const alias = aliasOf(name);
    if (alias === 'email') email = normalizeEmail(value);
    else if (alias !== undefined) traits[alias] = value.trim();
    // Not an answer: how long it took to fill in, the visitor's website id, and the ad's click.
    else if (!['_took', '_visitor', '_gclid'].includes(name)) answers[name] = value;
  }
  return ctx.db.transaction(() => {
    const source = `form:${input.formId}`;
    let contact: Contact | null = null;
    if (email !== null) {
      contact = contactWithTraits(ctx, email, traits, source);
      linkVisitor(ctx, input.fields._visitor, contact.id);
    }
    return recordEvent(ctx, {
      type: 'form.submitted',
      ...(contact === null ? { anonymousId: `form:${input.key}` } : { contactId: contact.id }),
      source: 'api',
      properties: { form: input.formId, answers },
      ...(input.at === undefined ? {} : { occurredAt: input.at.toISOString() }),
      idempotencyKey: `form:${input.key}`,
    });
  })();
}
