import type { Contact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { fillPersonalLinks } from './personalLinks.js';
import { recordValues, type RecordChoice, type RecordValues } from './recordFields.js';
import { expandSaved } from './savedBlockText.js';
import { expandSuggested } from './suggestProducts.js';
import { bodyFor, fieldValues, fillFields } from './templates.js';

/** An email for one person: their parts, saved blocks, links, fields and suggestions. */
export interface EmailContent extends RecordValues {
  /** Ready for renderBody. Empty when there is nothing in it for them (see `problem`). */
  source: string;
  /** The text for them before anything was filled in. */
  used: string;
  subject: string;
}

export function emailContent(
  ctx: Ctx,
  template: { subject: string; body: string },
  contact: Contact,
  businessName: string,
  choice?: RecordChoice,
  strict?: boolean,
): EmailContent {
  const own = bodyFor(ctx, template.body, contact.id);
  const records = recordValues(ctx, contact.id, `${template.subject}\n${own}`, choice, strict);
  const values = { ...fieldValues(ctx, contact, businessName), ...records.values };
  const filled = fillFields(fillPersonalLinks(own, values), values);
  const source = expandSuggested(ctx, filled, contact.id);
  // Only the page's colours, or nothing at all.
  const empty = source.split(/\n\s*\n/).every((b) => b.trim() === '' || b.startsWith('%% '));
  return {
    ...records,
    values,
    subject: fillFields(template.subject, values),
    source: empty ? '' : source,
    used: own,
    problem:
      records.problem ??
      (own === ''
        ? 'every part of it is for other people'
        : empty
          ? 'there is nothing in it for this person'
          : null),
  };
}

const SAMPLE_LINK = 'https://example.com/personal-link';

/** An email's text for nobody in particular, for previews of the design and test sends. */
export function sampleContent(ctx: Ctx, body: string): string {
  return expandSuggested(ctx, fillPersonalLinks(expandSaved(ctx, body), {}, SAMPLE_LINK), null);
}
