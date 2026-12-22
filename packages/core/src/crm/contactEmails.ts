import { z } from 'zod';
import { isErasedAddress } from '../channels/consent.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import {
  allEmails,
  assertEmailFree,
  EMAIL_LABELS,
  getContact,
  insertOtherEmail,
  mainEmailLabel,
  otherEmails,
  updateContact,
  type EmailLabel,
  type OtherEmail,
} from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { logChanges } from './history.js';
import { normalizeEmail } from './normalize.js';
import { parseInput } from './validation.js';

/**
 * A person's email addresses (work, home...). One is the main one, which everything uses;
 * marketing can be sent to another. An address is only ever on one person.
 */
export interface ContactEmail {
  address: string;
  /** Null when nobody said what kind it is. */
  label: EmailLabel | null;
  main: boolean;
  /** Marketing email goes to this one. */
  marketing: boolean;
}

export const MAX_OTHER_EMAILS = 5;

/** Every address of a person, the main one first. */
export function contactEmails(ctx: Ctx, contactId: string): ContactEmail[] {
  const contact = getContact(ctx, contactId);
  const others = otherEmails(ctx, contactId).map((o) => ({ ...o, main: false }));
  if (contact.email === null) return others;
  const main = {
    address: contact.email,
    label: mainEmailLabel(ctx, contactId),
    main: true,
    marketing: !others.some((o) => o.marketing),
  };
  return [main, ...others];
}

/** The other addresses in words, for the field history. */
const asText = (ctx: Ctx, contactId: string) => ({
  id: contactId,
  custom: {},
  otherEmails:
    otherEmails(ctx, contactId)
      .map((o) => `${o.address} (${o.label}${o.marketing ? ', gets marketing' : ''})`)
      .join(', ') || null,
});

/** Makes a change to the other addresses, with the history and timeline entry it needs. */
function change(ctx: Ctx, contactId: string, work: () => void): ContactEmail[] {
  ctx.db.transaction(() => {
    const before = asText(ctx, contactId);
    work();
    const changes = logChanges(ctx, 'contact', before, asText(ctx, contactId), ['otherEmails']);
    if (Object.keys(changes).length === 0) return;
    ctx.db
      .prepare('UPDATE contacts SET updated_at = ? WHERE id = ?')
      .run(timestamp(ctx), contactId);
    recordEvent(ctx, {
      type: 'contact.updated',
      contactId,
      source: 'system',
      properties: { changes },
    });
  })();
  return contactEmails(ctx, contactId);
}

const addSchema = z.object({ email: z.string(), label: z.enum(EMAIL_LABELS) }).strict();

/** Adds an address. It becomes the main one when the person had none. */
export function addContactEmail(
  ctx: Ctx,
  contactId: string,
  input: z.input<typeof addSchema>,
): ContactEmail[] {
  const v = parseInput(addSchema, input, 'email address');
  const address = normalizeEmail(v.email);
  if (address === null) throw new SamError('VALIDATION', 'That is not a full email address');
  const contact = getContact(ctx, contactId);
  if (allEmails(ctx, contact).includes(address)) {
    throw new SamError('CONFLICT', 'They already have that address');
  }
  assertEmailFree(ctx, address);
  if (isErasedAddress(ctx, 'email', address)) {
    throw new SamError(
      'CONFLICT',
      'The person with this address asked for their data to be erased, so it is not added again',
    );
  }
  if (contact.email === null) {
    updateContact(ctx, contactId, { email: address });
    return labelContactEmail(ctx, contactId, address, v.label);
  }
  if (otherEmails(ctx, contactId).length >= MAX_OTHER_EMAILS) {
    throw new SamError('VALIDATION', 'That is as many addresses as one person can have');
  }
  return change(ctx, contactId, () => {
    insertOtherEmail(ctx, contactId, address, v.label, timestamp(ctx));
  });
}

/** One of this person's addresses, or an error that says it isn't. */
function own(ctx: Ctx, contactId: string, email: string): ContactEmail {
  const address = normalizeEmail(email);
  const found = contactEmails(ctx, contactId).find((e) => e.address === address);
  if (found === undefined) throw new SamError('NOT_FOUND', 'This person has no such address');
  return found;
}

/** Makes an address the main one; the old main one stays as another address. */
export function setMainEmail(ctx: Ctx, contactId: string, email: string): ContactEmail[] {
  const { address } = own(ctx, contactId, email);
  updateContact(ctx, contactId, { email: address });
  return contactEmails(ctx, contactId);
}

/** Chooses which address marketing email goes to. Their permission and opt-outs stay as they are. */
export function setMarketingEmail(ctx: Ctx, contactId: string, email: string): ContactEmail[] {
  const { address } = own(ctx, contactId, email);
  return change(ctx, contactId, () => {
    ctx.db.prepare('UPDATE contact_emails SET marketing = 0 WHERE contact_id = ?').run(contactId);
    // The main address isn't in this table: with nothing marked, it is the one used.
    ctx.db.prepare('UPDATE contact_emails SET marketing = 1 WHERE address = ?').run(address);
  });
}

export function labelContactEmail(
  ctx: Ctx,
  contactId: string,
  email: string,
  label: EmailLabel,
): ContactEmail[] {
  const kind = parseInput(z.enum(EMAIL_LABELS), label, 'kind of address');
  const { address, main } = own(ctx, contactId, email);
  return change(ctx, contactId, () => {
    if (main) {
      ctx.db.prepare('UPDATE contacts SET email_label = ? WHERE id = ?').run(kind, contactId);
    } else {
      ctx.db.prepare('UPDATE contact_emails SET label = ? WHERE address = ?').run(kind, address);
    }
  });
}

/** Corrects one of the other addresses, which keeps its kind and whether it gets marketing. */
export function replaceOtherEmail(
  ctx: Ctx,
  contactId: string,
  old: OtherEmail,
  address: string,
): void {
  assertEmailFree(ctx, address, contactId);
  change(ctx, contactId, () => {
    ctx.db
      .prepare('UPDATE contact_emails SET address = ? WHERE address = ?')
      .run(address, old.address);
  });
}

/** Takes an address away. Without the main one, the next address becomes the main. */
export function removeContactEmail(ctx: Ctx, contactId: string, email: string): ContactEmail[] {
  const { address, main } = own(ctx, contactId, email);
  if (main) {
    updateContact(ctx, contactId, { email: null });
    return contactEmails(ctx, contactId);
  }
  return change(ctx, contactId, () => {
    ctx.db.prepare('DELETE FROM contact_emails WHERE address = ?').run(address);
  });
}
