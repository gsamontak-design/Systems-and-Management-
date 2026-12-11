import { describe, expect, it } from 'vitest';
import { seedEvalWorkspace } from '../src/ai/evals.js';
import { receiveChatMessage } from '../src/channels/chat.js';
import { sendBlocker, subscribe, suppress, suppressionReason } from '../src/channels/consent.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { addDealContact } from '../src/crm/dealContacts.js';
import { importContacts } from '../src/crm/import.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import { identify, recordEvent } from '../src/events/events.js';
import { audit, listAudit } from '../src/team/audit.js';
import { makeCtx } from './helpers.js';

function seeded() {
  const ctx = makeCtx();
  const ids = seedEvalWorkspace(ctx);
  const bo = ids.bo ?? '';
  const deal = createDeal(ctx, { name: 'Office flowers', amount: 900, contactId: bo });
  subscribe(ctx, bo, { channel: 'email', basis: 'consent', source: 'form' });
  recordEvent(ctx, { type: 'page.viewed', anonymousId: 'visitor-1', properties: { url: '/x' } });
  identify(ctx, 'visitor-1', bo);
  recordEvent(ctx, {
    type: 'form.submitted',
    contactId: bo,
    properties: { email: 'bo@chen.example', message: 'Call me' },
  });
  receiveChatMessage(ctx, { chat: 'chat1', text: 'Hello', email: 'bo@chen.example', key: 'k1' });
  ctx.db
    .prepare(
      `INSERT INTO messages (id, channel, contact_id, to_address, subject, status, created_at)
       VALUES ('m1', 'email', ?, 'bo@chen.example', 'Hi', 'sent', '2026-12-01T00:00:00.000Z')`,
    )
    .run(bo);
  return { ctx, ids, bo, deal };
}

describe('exportContactData', () => {
  it('gathers everything about one person', () => {
    const { ctx, bo, deal } = seeded();
    const data = exportContactData(ctx, bo);
    expect(data.contact).toMatchObject({ email: 'bo@chen.example' });
    expect(data.company).toBeNull();
    expect(data.deals).toEqual([expect.objectContaining({ id: deal.id })]);
    expect(data.dealRoles).toEqual([]);
    addDealContact(ctx, deal.id, bo, 'billing');
    expect(exportContactData(ctx, bo).dealRoles).toEqual([
      expect.objectContaining({ deal_id: deal.id, role: 'billing' }),
    ]);
    expect(data.tickets).toHaveLength(1);
    expect(data.invoices).toHaveLength(1);
    expect((data.lineItems as unknown[]).length).toBeGreaterThan(0);
    expect(data.repeatInvoices).toHaveLength(1);
    expect(data.messages).toHaveLength(1);
    expect(data.chats).toHaveLength(1);
    expect(data.chatMessages).toEqual([expect.objectContaining({ text: 'Hello' })]);
    expect(data.consent).toMatchObject({
      subscriptions: [expect.objectContaining({ status: 'subscribed' })],
      doNotSend: { email: null, sms: null },
    });
    expect(data.formEntries).toEqual([
      expect.objectContaining({ properties: { email: 'bo@chen.example', message: 'Call me' } }),
    ]);
    expect(data.websiteVisitorIds).toHaveLength(1);
    expect((data.timeline as unknown[]).length).toBeGreaterThan(3);
    expect(() => JSON.stringify(data)).not.toThrow();
  });

  it('works for a contact with no email or phone, and refuses an unknown one', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { firstName: 'Nina' });
    expect(exportContactData(ctx, c.id)).toMatchObject({ bookings: [], chats: [] });
    expect(() => exportContactData(ctx, 'nope')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});

describe('eraseContact', () => {
  it('needs the email typed exactly (any case) to confirm', () => {
    const { ctx, bo } = seeded();
    expect(() => eraseContact(ctx, bo, 'bo')).toThrow(/type "bo@chen.example"/);
    expect(() => eraseContact(ctx, bo, '')).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(getContact(ctx, bo).email).toBe('bo@chen.example');
    expect(eraseContact(ctx, bo, ' BO@chen.example ')).toEqual({ erased: true });
  });

  it('asks for the name when there is no email, or the id when there is neither', () => {
    const ctx = makeCtx();
    const named = createContact(ctx, { firstName: 'Nina', lastName: 'Ray' });
    expect(erasureConfirmation(named)).toBe('Nina Ray');
    const blank = createContact(ctx, { phone: '+447700900333' });
    expect(erasureConfirmation(blank)).toBe(blank.id);
    eraseContact(ctx, named.id, 'nina ray');
    expect(() => getContact(ctx, named.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('removes the person everywhere but keeps the business numbers', () => {
    const { ctx, bo, deal } = seeded();
    const before = (sql: string) => ctx.db.prepare(sql).get() as Record<string, number>;
    const events = before('SELECT count(*) AS n FROM events').n;
    const invoiced = before('SELECT sum(total_cents) AS t FROM invoices').t;
    eraseContact(ctx, bo, 'bo@chen.example');

    expect(() => getContact(ctx, bo)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    // Numbers stay, without the person.
    expect(getDeal(ctx, deal.id)).toMatchObject({ amountCents: 90_000, contactId: null });
    expect(before('SELECT sum(total_cents) AS t FROM invoices').t).toBe(invoiced);
    expect(before('SELECT count(*) AS n FROM invoices WHERE contact_id IS NOT NULL').n).toBe(0);
    expect(before('SELECT count(*) AS n FROM events').n).toBe(events);
    expect(before('SELECT count(*) AS n FROM messages').n).toBe(1);
    expect(before('SELECT count(*) AS n FROM tickets').n).toBe(1);
    // Nothing personal is left.
    const all = ctx.db
      .prepare(
        `SELECT group_concat(x, ' ') AS t FROM (
           SELECT properties AS x FROM events UNION ALL SELECT to_address FROM messages
           UNION ALL SELECT subject FROM tickets UNION ALL SELECT address FROM suppressions
           UNION ALL SELECT summary || details FROM audit_log)`,
      )
      .get() as { t: string };
    expect(all.t).not.toContain('chen.example');
    expect(all.t).not.toContain('900222');
    expect(all.t).not.toContain('Wrong flowers');
    for (const table of ['chats', 'chat_messages', 'ticket_messages', 'identities']) {
      expect(before(`SELECT count(*) AS n FROM ${table}`).n).toBe(0);
    }
    expect(
      before(
        "SELECT count(*) AS n FROM events WHERE properties <> '{\"erased\":true}' AND anonymous_id = 'visitor-1'",
      ).n,
    ).toBe(0);
    // The log says it happened, with no personal data.
    const [entry] = listAudit(ctx, { action: 'contact.erased' }).items;
    expect(entry?.objectId).toBe(bo);
    expect(entry?.summary).toContain('erased');
  });

  it('keeps them off every list: never emailed or imported again by accident', () => {
    const { ctx, bo } = seeded();
    suppress(ctx, 'email', 'bo@chen.example', 'complaint');
    eraseContact(ctx, bo, 'bo@chen.example');
    expect(
      ctx.db.prepare("SELECT count(*) AS n FROM suppressions WHERE address LIKE 'erased:%'").get(),
    ).toEqual({ n: 2 });
    expect(suppressionReason(ctx, 'email', 'BO@chen.example')).toBe('manual');
    expect(suppressionReason(ctx, 'sms', '+44 7700 900222')).toBe('manual');
    const report = importContacts(
      ctx,
      'Email,Phone,First name\nbo@chen.example,,Bo\n,+447700900222,Bo\nnew@x.example,,New\n',
    );
    expect(report).toMatchObject({ created: 1, failed: 2 });
    expect(report.errors[0]?.message).toContain('asked for their data to be erased');
    // If they come back on their own (a form), SAM still won't email them.
    const again = createContact(ctx, { email: 'bo@chen.example' });
    subscribe(ctx, again.id, { channel: 'email', basis: 'consent', source: 'form' });
    expect(sendBlocker(ctx, again.id, 'email', 'transactional')).toContain('do-not-send');
  });

  it('takes the person out of the activity log and the AI change requests', () => {
    const { ctx, bo } = seeded();
    const other = createContact(ctx, { email: 'other@x.example' });
    const log = (args: Record<string, unknown>) =>
      audit(ctx, {
        action: 'app.updateContact',
        summary: 'Sam used updateContact',
        details: { args },
      });
    log({ id: bo, patch: { phone: '+447700900222' } });
    log({ contact: { email: 'BO@chen.example' } });
    const kept = log({ id: other.id, patch: { firstName: 'Other' } });
    const pending = (id: string, args: Record<string, unknown>, status = 'waiting') =>
      ctx.db
        .prepare(
          `INSERT INTO pending_changes (id, tool, args, summary, requested_by, status, created_at)
           VALUES (?, 'update_contact', ?, 'Change an email', 'Claude', ?, '2026-12-01T00:00:00.000Z')`,
        )
        .run(id, JSON.stringify(args), status);
    pending('p1', { id: bo, email: 'bo@new.example' });
    pending('p2', { id: bo }, 'applied');
    pending('p3', { id: other.id });
    eraseContact(ctx, bo, 'bo@chen.example');

    const logged = listAudit(ctx, { action: 'app.updateContact' }).items;
    expect(logged.map((e) => e.details)).toEqual([
      { args: { id: other.id, patch: { firstName: 'Other' } } },
      { erased: true },
      { erased: true },
    ]);
    expect(logged.find((e) => e.id === kept.id)?.summary).toBe('Sam used updateContact');
    const changes = ctx.db
      .prepare('SELECT id, args, summary, status, decided_at FROM pending_changes ORDER BY id')
      .all() as { id: string; args: string; summary: string; status: string; decided_at: string }[];
    expect(changes.map((c) => [c.id, c.args, c.status])).toEqual([
      ['p1', '{"erased":true}', 'declined'],
      ['p2', '{"erased":true}', 'applied'],
      ['p3', JSON.stringify({ id: other.id }), 'waiting'],
    ]);
    expect(changes[0]?.summary).toContain('erased');
    expect(changes[0]?.decided_at).not.toBeNull();
  });

  it('the activity log still cannot be changed in any other way', () => {
    const { ctx, bo } = seeded();
    const entry = audit(ctx, { action: 'x.done', summary: 'Did x', details: { a: 1 } });
    const run = (sql: string) => () => ctx.db.prepare(sql).run();
    const cannot = /activity log cannot be changed/;
    expect(run(`UPDATE audit_log SET summary = 'y' WHERE id = '${entry.id}'`)).toThrow(cannot);
    expect(run(`UPDATE audit_log SET details = '{}' WHERE id = '${entry.id}'`)).toThrow(cannot);
    expect(
      run(
        `UPDATE audit_log SET details = '{"erased":true}', action = 'y' WHERE id = '${entry.id}'`,
      ),
    ).toThrow(cannot);
    expect(run(`DELETE FROM audit_log WHERE id = '${entry.id}'`)).toThrow(cannot);
    eraseContact(ctx, bo, 'bo@chen.example');
    expect(listAudit(ctx, { action: 'x.done' }).items[0]?.details).toEqual({ a: 1 });
    const [erased] = listAudit(ctx, { action: 'contact.erased' }).items;
    expect(run(`UPDATE audit_log SET details = '{}' WHERE id = '${erased?.id ?? ''}'`)).toThrow(
      cannot,
    );
  });

  it('erased events can never be changed back or linked to anyone', () => {
    const { ctx, bo } = seeded();
    eraseContact(ctx, bo, 'bo@chen.example');
    const other = createContact(ctx, { email: 'x@y.example' });
    const run = (sql: string) => () => ctx.db.prepare(sql).run();
    expect(
      run(`UPDATE events SET contact_id = '${other.id}' WHERE anonymous_id = 'erased'`),
    ).toThrow(/append-only/);
    expect(run(`UPDATE events SET properties = '{}' WHERE anonymous_id = 'erased'`)).toThrow(
      /append-only/,
    );
    // Ordinary events still can't be rewritten, only erased with the person removed.
    const e = recordEvent(ctx, { type: 'x.seen', contactId: other.id, properties: { a: 1 } });
    expect(run(`UPDATE events SET properties = '{"erased":true}' WHERE id = '${e.id}'`)).toThrow(
      /append-only/,
    );
    expect(run(`UPDATE events SET type = 'y.seen' WHERE id = '${e.id}'`)).toThrow(/append-only/);
  });
});
