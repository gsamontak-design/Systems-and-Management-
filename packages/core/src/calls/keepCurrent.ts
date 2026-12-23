import { z } from 'zod';
import { aiStopped } from '../ai/aiSwitch.js';
import type { ChatModel } from '../ai/model.js';
import { hidePrivate } from '../ai/private.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { defineCustomField } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { eventsAfter, type SamEvent } from '../events/events.js';
import { audit } from '../team/audit.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { noticeProgress, openDealOf } from './dealProgress.js';
import { emailDetails } from './emailDetails.js';
import { proposeDetail, saveAlone } from './suggestions.js';
import { DETAILS, newOwnField, ownFieldKey } from './suggestionTools.js';

/**
 * Details that keep themselves up to date: when a contact's email shows a new phone, job,
 * address or company, SAM proposes it with the line it saw it in. The owner can have a detail
 * saved by itself, which can be undone like every AI change, or have SAM leave it alone.
 */
export const KEEP_FIELDS = ['phone', 'jobTitle', 'address', 'company', 'email'] as const;
export type KeepField = (typeof KEEP_FIELDS)[number];
export const KEEP_CHOICES = ['off', 'ask', 'save'] as const;
export type KeepChoice = (typeof KEEP_CHOICES)[number];

const KEY = 'keep_current';

export interface KeepSetting {
  field: KeepField;
  label: string;
  choice: KeepChoice;
  /** Someone's email address decides who may reset things or gets mail: never without a yes. */
  maySave: boolean;
  /** False when contacts have no field to keep it in yet. */
  hasField: boolean;
}

const readMeta = (ctx: Ctx, key: string) =>
  ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(key) as
    string | undefined;
const writeMeta = (ctx: Ctx, key: string, value: string) => {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, value);
};

export function keepCurrentSettings(ctx: Ctx): KeepSetting[] {
  const saved = JSON.parse(readMeta(ctx, KEY) ?? '{}') as Partial<Record<KeepField, KeepChoice>>;
  return KEEP_FIELDS.map((field) => ({
    field,
    label: DETAILS.contact[field],
    choice: saved[field] ?? 'ask',
    maySave: field !== 'email',
    hasField: newOwnField(field) === null || ownFieldKey(ctx, field) !== null,
  }));
}

const saveSchema = z.object({ field: z.enum(KEEP_FIELDS), choice: z.enum(KEEP_CHOICES) }).strict();

export function saveKeepCurrent(ctx: Ctx, input: z.input<typeof saveSchema>): KeepSetting[] {
  const { field, choice } = parseInput(saveSchema, input, 'choice');
  if (field === 'email' && choice === 'save') {
    throw new SamError('VALIDATION', 'A new email address always needs a person’s yes');
  }
  const now = Object.fromEntries(keepCurrentSettings(ctx).map((s) => [s.field, s.choice]));
  ctx.db.transaction(() => {
    writeMeta(ctx, KEY, JSON.stringify({ ...now, [field]: choice }));
    audit(ctx, {
      action: 'keep_current.saved',
      objectType: 'workspace',
      summary: `New ${DETAILS.contact[field]} in an email: ${{ off: 'leave it', ask: 'ask first', save: 'save it by itself' }[choice]}`,
    });
  })();
  return keepCurrentSettings(ctx);
}

/** Adds the contact field a job title or address is kept in. */
export function addOwnField(ctx: Ctx, field: unknown): KeepSetting[] {
  const own = typeof field === 'string' ? newOwnField(field) : null;
  if (own === null) throw new SamError('VALIDATION', 'That detail needs no field of its own');
  if (ownFieldKey(ctx, String(field)) === null) {
    defineCustomField(ctx, { objectType: 'contact', type: 'text', ...own });
  }
  return keepCurrentSettings(ctx);
}

const DAY = 86_400_000;
/** Mail read for the first time can be years old, and so can its signature. */
const MAX_AGE = 14 * DAY;

/** The next emails with contacts that `key` has not seen, starting from when it first ran. */
function newEmails(ctx: Ctx, key: string, limit: number) {
  const cursor = readMeta(ctx, key);
  if (cursor === undefined) {
    const last = ctx.db.prepare('SELECT max(id) FROM events').pluck().get() as string | null;
    writeMeta(ctx, key, last ?? '');
    return [];
  }
  const oldest = new Date(ctx.now().getTime() - MAX_AGE).toISOString();
  return eventsAfter(ctx, cursor, limit).map((event) => {
    const { text } = event.properties;
    const mail =
      (event.type === 'email.replied' || event.type === 'email.saved') &&
      event.contactId !== null &&
      event.occurredAt >= oldest &&
      typeof text === 'string' &&
      text.trim() !== ''
        ? {
            contactId: event.contactId,
            text,
            incoming: event.type === 'email.replied' || event.properties.direction === 'in',
          }
        : null;
    return { event, mail };
  });
}

/** Proposes, or saves, what one email says about the contact who wrote it. */
export function detailsFromEmail(
  ctx: Ctx,
  registry: ActionRegistry,
  mail: { contactId: string; text: string; eventId: string },
): number {
  const contact = getContact(ctx, mail.contactId);
  if (contact.archivedAt !== null) return 0;
  const name = [contact.firstName, contact.lastName].filter((x) => x !== null).join(' ');
  const settings = keepCurrentSettings(ctx).filter((s) => s.choice !== 'off' && s.hasField);
  let made = 0;
  for (const found of emailDetails(mail.text, { name, phone: contact.phone })) {
    const setting = settings.find((s) => s.field === found.field);
    if (setting === undefined) continue;
    try {
      const change = proposeDetail(
        ctx,
        { type: 'contact', id: contact.id, field: found.field, value: found.value },
        { origin: 'email', sentence: found.sentence, eventId: mail.eventId },
      );
      if (change === null) continue;
      made++;
      if (setting.choice === 'save') saveAlone(ctx, registry, change);
    } catch (error) {
      if (!isSamError(error)) throw error;
    }
  }
  return made;
}

/** Looks through new emails for new details. Needs no AI. Returns how many it proposed. */
export function keepDetailsCurrent(ctx: Ctx, registry: ActionRegistry, limit = 500): number {
  let made = 0;
  for (const { event, mail } of newEmails(ctx, 'keep_current_after', limit)) {
    ctx.db.transaction(() => {
      if (mail?.incoming === true) {
        made += detailsFromEmail(ctx, registry, { ...mail, eventId: event.id });
      }
      writeMeta(ctx, 'keep_current_after', event.id);
    })();
  }
  return made;
}

const hasRules = (ctx: Ctx) =>
  ctx.db.prepare('SELECT 1 FROM deal_progress_rules').get() !== undefined;

/**
 * Lets the local AI look at new emails for deals that are ready for a next stage. An email
 * the AI could not read (it is off, or not started) waits for the next time.
 */
export async function progressFromEmails(
  ctx: Ctx,
  deps: { model: ChatModel; registry: ActionRegistry },
  limit = 200,
): Promise<number> {
  if (aiStopped(ctx) !== null) return 0;
  let made = 0;
  for (const { event, mail } of newEmails(ctx, 'deal_progress_after', limit)) {
    if (mail !== null && hasRules(ctx)) made += await progressFrom(ctx, deps, event, mail);
    writeMeta(ctx, 'deal_progress_after', event.id);
  }
  return made;
}

async function progressFrom(
  ctx: Ctx,
  deps: { model: ChatModel; registry: ActionRegistry },
  event: SamEvent,
  mail: { contactId: string; text: string },
): Promise<number> {
  const dealId = openDealOf(ctx, mail.contactId, mail.text);
  if (dealId === null) return 0;
  const done = await noticeProgress(ctx, deps, {
    dealId,
    contactId: mail.contactId,
    eventId: event.id,
    text: hidePrivate(ctx, mail.text),
  });
  return done === 'none' ? 0 : 1;
}
