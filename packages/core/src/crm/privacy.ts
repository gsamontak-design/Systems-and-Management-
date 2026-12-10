import { SamError } from '../errors.js';
import { suppressErased, suppressionReason } from '../channels/consent.js';
import type { Workspace } from '../config/workspace.js';
import { audit } from '../team/audit.js';
import { getCompany } from './companies.js';
import { getContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { eraseFiles, exportPersonFiles } from './files.js';
import { eraseHistory } from './history.js';

/**
 * Privacy requests for one person (GDPR / CCPA): a copy of everything SAM holds about them,
 * and erasing them for good. Erasing keeps the business's numbers (deal amounts, invoice
 * totals, how many emails went out) but removes the person from them.
 */

type Row = Record<string, unknown>;

function rows(ctx: Ctx, sql: string, ...params: unknown[]): Row[] {
  return ctx.db.prepare(sql).all(...params) as Row[];
}

/**
 * Everything about one contact, as one object ready to save as JSON. With the workspace, their
 * files (on them and on their tickets) come with their contents, base64 encoded.
 */
export function exportContactData(
  ctx: Ctx,
  contactId: string,
  workspace?: Workspace,
): Record<string, unknown> {
  const contact = getContact(ctx, contactId);
  const id = contactId;
  const of = (table: string) => rows(ctx, `SELECT * FROM ${table} WHERE contact_id = ?`, id);
  const tickets = of('tickets');
  const quotes = of('quotes');
  const invoices = of('invoices');
  const chats = rows(
    ctx,
    'SELECT * FROM chats WHERE contact_id = ? OR lower(visitor_email) = ?',
    id,
    contact.email,
  );
  const children = (sql: string, parents: Row[]) => parents.flatMap((p) => rows(ctx, sql, p.id));
  const timeline = of('events').map((e): Row => ({
    ...e,
    properties: JSON.parse(e.properties as string) as unknown,
  }));
  return {
    exportedAt: timestamp(ctx),
    contact,
    company: contact.companyId === null ? null : getCompany(ctx, contact.companyId),
    deals: of('deals'),
    dealRoles: of('deal_contacts'),
    emailConfirmations: of('opt_in_requests'),
    tickets,
    ticketMessages: children('SELECT * FROM ticket_messages WHERE ticket_id = ?', tickets),
    messages: of('messages'),
    chats,
    chatMessages: children('SELECT * FROM chat_messages WHERE chat_id = ?', chats),
    notes: of('notes'),
    equipment: of('assets'),
    tasks: of('tasks'),
    consent: {
      subscriptions: of('subscriptions'),
      topicOptOuts: of('topic_optouts'),
      doNotSend: {
        email: contact.email === null ? null : suppressionReason(ctx, 'email', contact.email),
        sms: contact.phone === null ? null : suppressionReason(ctx, 'sms', contact.phone),
      },
    },
    formEntries: timeline.filter((e) => e.type === 'form.submitted'),
    bookings: rows(
      ctx,
      'SELECT * FROM bookings WHERE contact_id = ? OR lower(email) = ?',
      id,
      contact.email,
    ),
    quotes,
    invoices,
    lineItems: [
      ...children('SELECT * FROM line_items WHERE quote_id = ?', quotes),
      ...children('SELECT * FROM line_items WHERE invoice_id = ?', invoices),
    ],
    payments: children('SELECT * FROM payments WHERE invoice_id = ?', invoices),
    repeatInvoices: of('recurring_invoices'),
    surveyAnswers: of('survey_responses'),
    customRecords: of('custom_records'),
    automationRuns: of('enrollments'),
    score: of('contact_scores')[0] ?? null,
    websiteVisitorIds: of('identities'),
    mergedDuplicates: rows(ctx, 'SELECT * FROM contact_merges WHERE primary_id = ?', id),
    fieldHistory: rows(
      ctx,
      "SELECT * FROM record_changes WHERE record_type = 'contact' AND record_id = ? ORDER BY id",
      id,
    ),
    files: exportPersonFiles(ctx, workspace, id),
    timeline,
  };
}

/** What must be typed to erase a contact: their email, or their name if they have none. */
export function erasureConfirmation(contact: Contact): string {
  return (
    contact.email ??
    ([contact.firstName, contact.lastName].filter((p) => p !== null && p !== '').join(' ') ||
      contact.id)
  );
}

/**
 * Permanently removes a contact's personal data. `confirmation` must be their email (or
 * name when they have none). Records stay where the business needs the numbers, with the
 * person taken out; their email and phone are kept only as a one-way hash on the
 * do-not-send list, so they are never emailed or imported again by accident. Their files
 * (on them and on their tickets) are deleted from the workspace, backup copies included.
 */
export function eraseContact(
  ctx: Ctx,
  contactId: string,
  confirmation: string,
  workspace?: Workspace,
): { erased: true } {
  const contact = getContact(ctx, contactId);
  const expected = erasureConfirmation(contact);
  if (confirmation.trim().toLowerCase() !== expected.toLowerCase()) {
    throw new SamError(
      'VALIDATION',
      `To erase this contact, type "${expected}" exactly to confirm`,
    );
  }
  const id = contactId;
  const run = (sql: string, ...params: unknown[]) => ctx.db.prepare(sql).run(...params);
  const removeFileBytes = ctx.db.transaction(() => {
    const removeBytes = eraseFiles(ctx, workspace, id);
    // Timeline events stay (so counts add up) but lose their details and the person.
    run(
      `UPDATE events SET properties = '{"erased":true}', contact_id = NULL,
         anonymous_id = CASE WHEN company_id IS NULL AND deal_id IS NULL THEN 'erased' END
       WHERE contact_id = ?
         OR anonymous_id IN (SELECT anonymous_id FROM identities WHERE contact_id = ?)`,
      id,
      id,
    );
    run("UPDATE messages SET contact_id = NULL, to_address = 'erased' WHERE contact_id = ?", id);
    run(
      'DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run(
      'UPDATE time_entries SET note = NULL WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run("UPDATE tickets SET subject = '(erased)', contact_id = NULL WHERE contact_id = ?", id);
    run('DELETE FROM chats WHERE contact_id = ? OR lower(visitor_email) = ?', id, contact.email);
    run('DELETE FROM bookings WHERE contact_id = ? OR lower(email) = ?', id, contact.email);
    run('UPDATE survey_responses SET contact_id = NULL, comment = NULL WHERE contact_id = ?', id);
    run('UPDATE quotes SET decided_by = NULL WHERE contact_id = ?', id);
    if (contact.email !== null) suppressErased(ctx, 'email', contact.email);
    if (contact.phone !== null) suppressErased(ctx, 'sms', contact.phone);
    // Notes, tasks, consent, scores, automation runs and visitor ids go with the contact;
    // deals, quotes, invoices, custom records and equipment stay, without the person.
    run('DELETE FROM contacts WHERE id = ?', id);
    eraseHistory(ctx, 'contact', id);
    // The activity log keeps who did what and when, but entries about the person lose their
    // details; changes the AI asked for about them lose theirs too (and no longer wait).
    const needles = [id, contact.email, contact.phone].filter((n): n is string => n !== null);
    const names = (column: string) =>
      needles.map(() => `instr(lower(${column}), lower(?)) > 0`).join(' OR ');
    run(
      `UPDATE audit_log SET details = '{"erased":true}'
       WHERE details <> '{"erased":true}'
         AND ((object_type = 'contact' AND object_id = ?) OR ${names('details')})`,
      id,
      ...needles,
    );
    run(
      `UPDATE pending_changes SET args = '{"erased":true}',
         summary = 'A change about a contact who was erased',
         status = CASE status WHEN 'waiting' THEN 'declined' ELSE status END,
         decided_at = coalesce(decided_at, ?)
       WHERE ${names('args')} OR ${names('summary')}`,
      timestamp(ctx),
      ...needles,
      ...needles,
    );
    audit(ctx, {
      action: 'contact.erased',
      objectType: 'contact',
      objectId: id,
      summary: 'A contact was erased at their request. Their personal data was removed.',
    });
    return removeBytes;
  })();
  removeFileBytes();
  return { erased: true };
}
