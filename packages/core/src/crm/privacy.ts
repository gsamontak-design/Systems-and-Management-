import { eraseFromReceipts } from '../ai/receiptLog.js';
import { aiRecordsAbout, eraseAiRecordsAbout } from '../ai/questionLog.js';
import { SamError } from '../errors.js';
import { marketingSuppression, suppressErased, suppressionReason } from '../channels/consent.js';
import { eraseChatFiles, exportChatFiles } from '../channels/chatFiles.js';
import { eraseTextFiles, exportTextFiles } from '../channels/textInbox.js';
import type { Workspace } from '../config/workspace.js';
import { dropFormFilesOf } from '../forms/formFiles.js';
import { forgetCardsOf } from '../revenue/cardsToForget.js';
import { assistantAsksOf, eraseAssistantAsks } from '../aidoor/requests.js';
import { eraseHeldEntries, heldEntriesOf } from '../forms/heldEntries.js';
import { forgetGuest } from '../marketing/gatherings.js';
import { audit } from '../team/audit.js';
import { eraseCallNotes, exportCallNotes } from '../calls/callNotes.js';
import { dialNumber } from '../calls/phoneNumbers.js';
import { phoneSettings } from '../calls/phoneSettings.js';
import { getCompany } from './companies.js';
import { contactLinks } from './contactLinks.js';
import { allEmails, getContact, type Contact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { eraseFiles, exportPersonFiles } from './files.js';
import { eraseHistory } from './history.js';
import { lookupRowsAbout } from '../workflows/lookupTables.js';
import { agentNotesAbout, eraseFromAgents } from '../ai/agents.js';

/**
 * Privacy requests for one person (GDPR / CCPA): a copy of everything SAM holds about them,
 * and erasing them for good. Erasing keeps the business's numbers (deal amounts, invoice
 * totals, how many emails went out) but removes the person from them.
 */

type Row = Record<string, unknown>;

/** What a row of a lookup table about this person holds. */
const addresses = (ctx: Ctx, c: Contact) =>
  [...allEmails(ctx, c), c.phone].filter((x) => x !== null);

/** Their addresses and full name, to find them in what an AI agent wrote in its own words. */
const namesOf = (ctx: Ctx, c: Contact) => [
  ...addresses(ctx, c),
  ...(c.firstName === null || c.lastName === null ? [] : [`${c.firstName} ${c.lastName}`]),
];

/**
 * How the AI's own records may name this person: id, addresses and full name. For a copy of
 * their data (`onlyTheirs`), not a name someone else has too.
 */
function namedAs(ctx: Ctx, c: Contact, onlyTheirs = false): string[] {
  const known = [c.id, ...addresses(ctx, c)];
  if (c.firstName === null || c.lastName === null) return known;
  const others = ctx.db
    .prepare('SELECT 1 FROM contacts WHERE id <> ? AND first_name = ? AND last_name = ? LIMIT 1')
    .get(c.id, c.firstName, c.lastName);
  return onlyTheirs && others !== undefined ? known : [...known, `${c.firstName} ${c.lastName}`];
}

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
  const conversations = of('mail_conversations');
  const orders = of('sales_orders');
  const emails = JSON.stringify(allEmails(ctx, contact));
  const chats = rows(
    ctx,
    'SELECT * FROM chats WHERE contact_id = ? OR lower(visitor_email) IN (SELECT value FROM json_each(?))',
    id,
    emails,
  );
  const children = (sql: string, parents: Row[]) => parents.flatMap((p) => rows(ctx, sql, p.id));
  const timeline = of('events').map((e): Row => ({
    ...e,
    properties: JSON.parse(e.properties as string) as unknown,
  }));
  return {
    exportedAt: timestamp(ctx),
    contact,
    otherEmails: of('contact_emails'),
    company: contact.companyId === null ? null : getCompany(ctx, contact.companyId),
    deals: of('deals'),
    dealRoles: of('deal_contacts'),
    emailConfirmations: of('opt_in_requests'),
    tickets,
    ticketMessages: children('SELECT * FROM ticket_messages WHERE ticket_id = ?', tickets),
    ticketSteps: children('SELECT * FROM ticket_steps WHERE ticket_id = ?', tickets),
    repeatTickets: of('recurring_tickets'),
    // Who was copied in secret is not theirs to know.
    messages: of('messages').map(({ bcc: _bcc, ...m }) => m),
    // The secret only opens files in the visitor's own browser.
    chats: chats.map(({ secret: _secret, ...c }) => c),
    chatFiles: exportChatFiles(
      ctx,
      workspace,
      chats.map((c) => String(c.id)),
    ),
    aiAnswers: children('SELECT * FROM ai_answers WHERE chat_id = ?', chats),
    chatQuestions: children('SELECT * FROM chat_leads WHERE chat_id = ?', chats),
    aiAnswersToTexts: children(
      'SELECT * FROM text_answers WHERE conversation_id = ?',
      conversations,
    ),
    chatMessages: children('SELECT * FROM chat_messages WHERE chat_id = ?', chats),
    notes: of('notes'),
    callNotes: exportCallNotes(ctx, id),
    calls: of('phone_calls'),
    missedCalls: of('missed_calls'),
    aiCalls: of('ai_calls'),
    callChoices: of('call_choices')[0] ?? null,
    callLists: rows(
      ctx,
      `SELECT l.name, p.outcome, p.done_at FROM dial_people p JOIN dial_lists l ON l.id = p.list_id
       WHERE p.contact_id = ? ORDER BY l.id`,
      id,
    ),
    suggestedChanges: of('ai_suggestions'),
    emailConversations: conversations,
    emails: children('SELECT * FROM mail_messages WHERE conversation_id = ?', conversations),
    textPictures: exportTextFiles(ctx, workspace, id),
    textsWaiting:
      contact.phone === null
        ? []
        : rows(ctx, 'SELECT * FROM text_held WHERE phone = ?', contact.phone),
    textCampaigns: rows(
      ctx,
      `SELECT c.name, p.status, p.reason, p.done_at FROM text_campaign_people p
       JOIN text_campaigns c ON c.id = p.campaign_id WHERE p.contact_id = ? ORDER BY p.done_at`,
      id,
    ),
    ageCheck: of('age_checks')[0] ?? null,
    referralPartner: of('referral_partners')[0] ?? null,
    referralRewards: rows(
      ctx,
      `SELECT r.kind, r.amount_cents, r.currency, r.note, r.created_at FROM referral_rewards r
       JOIN referral_partners p ON p.id = r.partner_id WHERE p.contact_id = ? ORDER BY r.id`,
      id,
    ),
    // That someone brought them in; who that was is not theirs to have.
    referredBySomeone: rows(
      ctx,
      'SELECT source, created_at FROM referrals WHERE contact_id = ?',
      id,
    ),
    loyaltyPoints: of('loyalty_points'),
    shopOrders: of('shop_orders'),
    shopBaskets: of('shop_baskets'),
    discordNames: of('discord_people'),
    socialAccounts: of('social_people'),
    advertisingConsent: of('ad_consents')[0] ?? null,
    emailsWaiting: rows(
      ctx,
      'SELECT * FROM mail_held WHERE lower(contact_address) IN (SELECT value FROM json_each(?))',
      emails,
    ),
    handPickedLists: rows(
      ctx,
      `SELECT s.name, m.added_at FROM segment_members m JOIN segments s ON s.id = m.segment_id
       WHERE m.contact_id = ? ORDER BY s.name`,
      id,
    ),
    eventSignUps: rows(
      ctx,
      `SELECT g.name, g.starts_at, x.status, x.added_at, x.updated_at FROM gathering_guests x
       JOIN gatherings g ON g.id = x.gathering_id WHERE x.contact_id = ? ORDER BY g.starts_at`,
      id,
    ),
    equipment: of('assets'),
    visits: of('field_jobs'),
    // Not the hashes of codes and answers: they only help someone guess.
    callerChecks: of('caller_checks').map(({ code_hash: _hash, ...c }) => c),
    securityQuestion: of('caller_questions').map(({ answer_hash: _hash, ...q }) => q)[0] ?? null,
    tasks: of('tasks'),
    projects: of('projects'),
    serviceContracts: of('service_contracts'),
    writtenContracts: of('written_contracts'),
    // Not the links' secrets: anyone with one could sign.
    documentsToSign: rows(
      ctx,
      `SELECT id, label, email, sha256, status, created_at, finished_at, evidence, document
       FROM signature_requests WHERE contact_id = ?`,
      id,
    ).map((r) => ({ ...r, document: (r.document as Buffer).toString('base64') })),
    consent: {
      subscriptions: of('subscriptions'),
      topicOptOuts: of('topic_optouts'),
      doNotSend: {
        email: marketingSuppression(ctx, contact),
        sms: contact.phone === null ? null : suppressionReason(ctx, 'sms', contact.phone),
        whatsapp: contact.phone === null ? null : suppressionReason(ctx, 'whatsapp', contact.phone),
      },
    },
    formEntries: timeline.filter((e) => e.type === 'form.submitted'),
    formEntriesWaiting: heldEntriesOf(ctx, allEmails(ctx, contact)),
    askedByAiAssistants: assistantAsksOf(ctx, id, allEmails(ctx, contact)),
    withdrawals: rows(
      ctx,
      'SELECT * FROM withdrawals WHERE contact_id = ? OR lower(email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    ),
    bookings: rows(
      ctx,
      'SELECT * FROM bookings WHERE contact_id = ? OR lower(email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    ),
    quotes,
    invoices,
    lineItems: [
      ...children('SELECT * FROM line_items WHERE quote_id = ?', quotes),
      ...children('SELECT * FROM line_items WHERE invoice_id = ?', invoices),
    ],
    payments: children('SELECT * FROM payments WHERE invoice_id = ?', invoices),
    refunds: children(
      `SELECT r.id, r.amount_cents, r.status, r.reason, r.created_at, r.finished_at FROM refunds r
       JOIN payments p ON p.id = r.payment_id WHERE p.invoice_id = ?`,
      invoices,
    ),
    bankLines: children(
      `SELECT DISTINCT l.booked_on, l.amount_cents, l.currency, l.payer, l.reference FROM bank_lines l
       JOIN bank_line_payments b ON b.line_id = l.id JOIN payments p ON p.id = b.payment_id
       WHERE p.invoice_id = ?`,
      invoices,
    ),
    lateFees: children('SELECT * FROM late_fees WHERE invoice_id = ?', invoices),
    paymentStages: [
      ...children('SELECT * FROM payment_stages WHERE quote_id = ?', quotes),
      ...children('SELECT * FROM payment_stages WHERE order_id = ?', orders),
    ],
    creditNotes: children('SELECT * FROM credit_notes WHERE invoice_id = ?', invoices),
    orders,
    orderLines: children('SELECT * FROM sales_order_lines WHERE order_id = ?', orders),
    repeatInvoices: of('recurring_invoices'),
    surveyAnswers: of('survey_responses'),
    customRecords: of('custom_records'),
    // What others are to them; who those others are is not theirs to have beyond the name.
    linkedPeople: contactLinks(ctx, id).map(({ label, name }) => ({ label, name })),
    placeOnMap: of('map_places')[0] ?? null,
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
    fileTexts: rows(
      ctx,
      `SELECT l.* FROM file_listens l JOIN files f ON f.id = l.file_id
       WHERE f.contact_id = ? OR f.ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)`,
      id,
      id,
    ),
    // Not the links' secrets: anyone with one could open the file.
    documentLinks: rows(
      ctx,
      `SELECT l.id, l.file_id, l.created_at, l.expires_at, l.turned_off_at,
         (SELECT json_group_array(o.opened_at) FROM file_link_opens o WHERE o.link_id = l.id) AS opened_at
       FROM file_links l JOIN files f ON f.id = l.file_id
       WHERE f.contact_id = ? OR f.ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)`,
      id,
      id,
    ),
    // Nor those of the portal and the shared plans.
    filesShared: of('portal_shares').map(({ token: _token, ...s }) => s),
    filesSent: of('portal_uploads'),
    linkedFiles: of('cloud_links'),
    filesSentWithForms: of('form_files'),
    automaticCardPayments: of('card_agreements'),
    cardsForMissedBookings: of('booking_cards'),
    waitingForBookings: of('booking_waits'),
    packsAndMemberships: of('offer_sales'),
    giftCardsBought: of('gift_cards'),
    onlinePayments: of('online_payments'),
    ownSurveyAnswers: of('own_survey_answers'),
    eInvoiceDetails: of('e_invoice_buyers'),
    sharedPlans: rows(
      ctx,
      `SELECT s.* FROM deal_plan_steps s JOIN deals d ON d.id = s.deal_id
       WHERE d.contact_id = ? ORDER BY s.deal_id, s.due_on, s.id`,
      id,
    ),
    tableRows: lookupRowsAbout(ctx, addresses(ctx, contact)),
    aiRecords: aiRecordsAbout(ctx, namedAs(ctx, contact, true)),
    aiAgentNotes: agentNotesAbout(ctx, namesOf(ctx, contact)),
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
  /** Why, for the activity log. */
  why = 'at their request',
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
  const about = addresses(ctx, contact);
  const inAgents = namesOf(ctx, contact);
  const emailList = allEmails(ctx, contact);
  const emails = JSON.stringify(emailList);
  const run = (sql: string, ...params: unknown[]) => ctx.db.prepare(sql).run(...params);
  const removeFileBytes = ctx.db.transaction(() => {
    run('DELETE FROM move_records WHERE record_id = ?', id);
    const removeBytes = eraseFiles(ctx, workspace, id);
    const chatIds = rows(
      ctx,
      'SELECT id FROM chats WHERE contact_id = ? OR lower(visitor_email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    ).map((c) => String(c.id));
    const removeChatBytes = eraseChatFiles(ctx, workspace, chatIds);
    const removeSounds = eraseCallNotes(ctx, workspace, id);
    const removePictures = eraseTextFiles(ctx, workspace, id);
    // Timeline events stay (so counts add up) but lose their details and the person.
    run(
      `UPDATE events SET properties = '{"erased":true}', contact_id = NULL,
         anonymous_id = CASE WHEN company_id IS NULL AND deal_id IS NULL THEN 'erased' END
       WHERE contact_id = ?
         OR anonymous_id IN (SELECT anonymous_id FROM identities WHERE contact_id = ?)`,
      id,
      id,
    );
    run(
      `UPDATE messages SET contact_id = NULL, to_address = 'erased', cc = NULL, bcc = NULL,
         attachments = NULL WHERE contact_id = ?`,
      id,
    );
    run(
      'DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run(
      'DELETE FROM ticket_steps WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run('UPDATE projects SET details = NULL WHERE contact_id = ?', id);
    // The card keeps its worth, for whoever holds the code.
    run(
      `UPDATE gift_cards SET to_name = NULL, to_email = NULL, message = NULL
       WHERE contact_id = ? OR lower(to_email) IN (SELECT value FROM json_each(?))`,
      id,
      emails,
    );
    // SAM's copy of a review they left somewhere no longer names them.
    if (contact.firstName !== null && contact.lastName !== null) {
      run(
        "UPDATE reviews SET author = 'Someone' WHERE lower(author) = lower(?)",
        `${contact.firstName} ${contact.lastName}`,
      );
    }
    run('UPDATE service_contracts SET notes = NULL WHERE contact_id = ?', id);
    run(
      'UPDATE time_entries SET note = NULL WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run(
      'DELETE FROM ticket_hints WHERE ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)',
      id,
    );
    run(
      `UPDATE field_jobs SET title = '(erased)', details = NULL, address = NULL, work_done = NULL,
         signed_name = NULL, signed_drawing = NULL, checks = '[]', lines = '[]', tell_error = NULL
       WHERE contact_id = ? OR ticket_id IN (SELECT id FROM tickets WHERE contact_id = ?)`,
      id,
      id,
    );
    run(
      "UPDATE tickets SET subject = '(erased)', custom = '{}', contact_id = NULL WHERE contact_id = ?",
      id,
    );
    run(
      'DELETE FROM chats WHERE contact_id = ? OR lower(visitor_email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    );
    run(
      'DELETE FROM withdrawals WHERE contact_id = ? OR lower(email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    );
    run(
      'DELETE FROM bookings WHERE contact_id = ? OR lower(email) IN (SELECT value FROM json_each(?))',
      id,
      emails,
    );
    run('UPDATE survey_responses SET contact_id = NULL, comment = NULL WHERE contact_id = ?', id);
    run(
      'UPDATE deal_plan_steps SET done_by = NULL WHERE deal_id IN (SELECT id FROM deals WHERE contact_id = ?)',
      id,
    );
    run(
      `UPDATE deal_plans SET in_portal = 0, token = NULL, token_hash = NULL, expires_at = NULL
       WHERE deal_id IN (SELECT id FROM deals WHERE contact_id = ?)`,
      id,
    );
    run('UPDATE quotes SET decided_by = NULL WHERE contact_id = ?', id);
    run(
      `UPDATE refunds SET reason = NULL WHERE payment_id IN (SELECT p.id FROM payments p
         JOIN invoices i ON i.id = p.invoice_id WHERE i.contact_id = ?)`,
      id,
    );
    // The bank wrote their name; the amount and the day stay, for the books.
    run(
      `UPDATE bank_lines SET payer = '(erased)', reference = ''
       WHERE id IN (SELECT b.line_id FROM bank_line_payments b JOIN payments p ON p.id = b.payment_id
           JOIN invoices i ON i.id = p.invoice_id WHERE i.contact_id = ?)
         OR (? <> '' AND ? <> '' AND instr(lower(payer), lower(?)) > 0 AND instr(lower(payer), lower(?)) > 0)`,
      id,
      contact.firstName ?? '',
      contact.lastName ?? '',
      contact.firstName ?? '',
      contact.lastName ?? '',
    );
    forgetGuest(ctx, id);
    // Their own conversations go with the contact; here, copies of other people's emails.
    run(
      'DELETE FROM mail_held WHERE lower(contact_address) IN (SELECT value FROM json_each(?))',
      emails,
    );
    run(
      'UPDATE company_prospects SET email = NULL WHERE lower(email) IN (SELECT value FROM json_each(?))',
      emails,
    );
    for (const email of emailList) {
      run(
        `UPDATE mail_messages SET to_addresses = replace(to_addresses, @quoted, '"erased"'),
           cc = replace(cc, @quoted, '"erased"') WHERE instr(to_addresses || cc, @quoted) > 0`,
        { quoted: JSON.stringify(email) },
      );
    }
    // What they signed, or were asked to sign, is about them in every line.
    run('DELETE FROM written_contracts WHERE contact_id = ?', id);
    eraseHeldEntries(ctx, allEmails(ctx, contact));
    eraseAssistantAsks(ctx, id, allEmails(ctx, contact));
    // Answers kept for a day in case an app asks twice; the repeat still changes nothing.
    ctx.db.prepare('UPDATE api_answers SET answer = NULL').run();
    dropFormFilesOf(ctx, contact.id);
    forgetCardsOf(ctx, contact.id);
    for (const email of emailList) suppressErased(ctx, 'email', email);
    if (contact.phone !== null) {
      suppressErased(ctx, 'sms', contact.phone);
      suppressErased(ctx, 'whatsapp', contact.phone);
      run('DELETE FROM text_held WHERE phone = ?', contact.phone);
      const number = dialNumber(contact.phone, phoneSettings(ctx).country);
      run('DELETE FROM missed_calls WHERE number = ?', number);
      run(
        'DELETE FROM call_notes WHERE id IN (SELECT note_id FROM ai_calls WHERE number = ?)',
        number,
      );
      run('DELETE FROM ai_calls WHERE number = ?', number);
    }
    // What was paid to a partner stays in the numbers; their code may have their name in it.
    run(
      "UPDATE referral_partners SET code = 'gone-' || lower(id), active = 0 WHERE contact_id = ?",
      id,
    );
    // Links to other people, their place on the map,
    // notes, tasks, consent, scores, automation runs and visitor ids go with the contact;
    // deals, quotes, invoices, custom records, equipment,
    // projects and service contracts stay, without the person. Links to their files went with
    // the files.
    run('DELETE FROM contacts WHERE id = ?', id);
    eraseHistory(ctx, 'contact', id);
    for (const row of lookupRowsAbout(ctx, about)) {
      run('DELETE FROM lookup_rows WHERE id = ?', row.id);
    }
    eraseFromAgents(ctx, inAgents);
    eraseAiRecordsAbout(ctx, namedAs(ctx, contact));
    eraseFromReceipts(ctx, [id]);
    // The activity log keeps who did what and when, but entries about the person lose their
    // details; changes the AI asked for about them lose theirs too (and no longer wait).
    const needles = [id, ...about];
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
      summary: `A contact was erased ${why}. Their personal data was removed.`,
    });
    return () => {
      removeBytes();
      removeChatBytes();
      removeSounds();
      removePictures();
    };
  })();
  removeFileBytes();
  return { erased: true };
}
