import { createTask } from './activities.js';
import { getContact } from './contacts.js';
import type { Ctx } from './context.js';
import { missingEntryDetails } from './entryRules.js';

/**
 * Entry rules for people who arrive by themselves (a form, booking, email or chat). Nobody is
 * there to fill in what is missing, so the person is always kept, and a task asks the team
 * for the details the rules need.
 */
export function flagMissingDetails(ctx: Ctx, contactId: string): void {
  const contact = getContact(ctx, contactId);
  const missing = missingEntryDetails(ctx, contact);
  if (missing.length === 0) return;
  const who =
    [contact.firstName, contact.lastName].filter((n) => n !== null).join(' ') || contact.email;
  createTask(ctx, {
    title: `Fill in the missing details of ${who ?? 'a new contact'}`.slice(0, 200),
    details: `Your entry rules ask for: ${missing.join(', ')}.`,
    contactId,
  });
}
