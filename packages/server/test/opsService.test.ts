import { describe, expect, it } from 'vitest';
import {
  receiveChatMessage,
  saveRelayConnection,
  saveSettings,
  type EmailTransport,
} from '@sam/core';
import { owner, teammate } from './kit.js';

const relay = {
  url: 'https://relay.invalid',
  siteId: 'site_abcdefghijklmnop',
  pullKey: 'k'.repeat(32),
};

describe('app API: service area', () => {
  it('website chat: list, read, reply, close, turn into a ticket', async () => {
    const { ok, call, ctx } = await owner();
    receiveChatMessage(ctx, {
      chat: 'chat_visitor_000001',
      text: 'Do you deliver on Sundays?',
      email: 'vic@visitor.example',
      name: 'Vic',
      key: 'k1',
    });
    const chats = await ok<{ id: string; unread: number }[]>('chats', { status: 'open' });
    expect(chats).toHaveLength(1);
    const id = chats[0]?.id ?? '';
    const one = await ok<{ messages: { text: string }[] }>('chat', { id });
    expect(one.messages[0]?.text).toBe('Do you deliver on Sundays?');
    await ok('replyToChat', { id, text: 'Yes we do!' });
    expect((await ok<{ unread: number }>('markChatRead', { id })).unread).toBe(0);
    const ticket = await ok<{ id: string; subject: string }>('ticketFromChat', { id, ticket: {} });
    expect(ticket.subject).toContain('Sundays');
    expect(await ok('setChatStatus', { id, status: 'closed' })).toMatchObject({ status: 'closed' });
    expect(await ok('chats', { status: 'open' })).toEqual([]);
    expect(await ok<unknown[]>('chats')).toHaveLength(1);
    expect(await ok('chatBot')).toEqual({ on: false });
    expect(await ok('saveChatBot', { on: true, fallback: 'Hi!' })).toEqual({
      on: true,
      fallback: 'Hi!',
    });
    expect((await call('saveChatBot', { on: 'yes' })).status).toBe(400);
    expect((await call('setChatStatus', { id, status: 'maybe' })).status).toBe(400);
    expect(await ok('chatSnippet')).toBeNull();
    saveRelayConnection(ctx, relay);
    expect(await ok<string>('chatSnippet')).toContain('/chat.js');
  });

  it('snippets: save, fill in for a person, change, delete', async () => {
    const { ok, ids } = await owner();
    const s = await ok<{ id: string }>('createSnippet', {
      snippet: { shortcut: 'hi', body: 'Hi {{firstName|there}}!' },
    });
    expect(await ok<unknown[]>('snippets')).toHaveLength(1);
    expect(await ok('fillSnippet', { id: 'hi', contactId: ids.ann })).toEqual({ text: 'Hi Ann!' });
    expect(await ok('fillSnippet', { id: 'hi' })).toEqual({ text: 'Hi there!' });
    await ok('updateSnippet', { id: s.id, snippet: { shortcut: 'hello', body: 'Hello' } });
    await ok('deleteSnippet', { id: s.id });
  });

  it('help centre: write, search, publish (with and without the relay), delete', async () => {
    const { ok, ctx } = await owner();
    const a = await ok<{ id: string }>('createArticle', {
      article: {
        title: 'Delivery days',
        body: 'We deliver Monday to Saturday.',
        tags: ['delivery'],
      },
    });
    expect(await ok<{ id: string }[]>('articles')).toContainEqual(
      expect.objectContaining({ id: a.id }),
    );
    expect(await ok<{ id: string }[]>('articles', { search: 'Saturday' })).toEqual([
      expect.objectContaining({ id: a.id }),
    ]);
    await ok('updateArticle', { id: a.id, patch: { category: 'Orders' } });
    expect(await ok('article', { id: a.id })).toMatchObject({ category: 'Orders' });
    expect(await ok('publishArticle', { id: a.id, published: true })).toMatchObject({
      live: false,
    });
    expect(await ok('helpCentreAddress')).toBeNull();
    saveRelayConnection(ctx, relay);
    expect(await ok<string>('helpCentreAddress')).toContain('/help');
    expect(await ok('publishArticle', { id: a.id, published: false })).toMatchObject({
      live: false,
    });
    await ok('deleteArticle', { id: a.id });
  });

  it('bookings: pages, free times, booking, rescheduling, cancelling, calendars', async () => {
    const { ok, call, ctx } = await owner();
    saveSettings(ctx, { timezone: 'Europe/London' });
    const page = await ok<{ id: string; slug: string }>('createBookingPage', {
      page: {
        title: 'Flower consultation',
        durationMinutes: 30,
        noticeMinutes: 0,
        availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
      },
    });
    expect(await ok<unknown[]>('bookingPages')).toHaveLength(1);
    const view = await ok<{ slots: { start: string }[]; address: string | null }>('bookingPage', {
      id: page.id,
    });
    expect(view.address).toBeNull();
    const [first, second] = view.slots;
    expect(first).toBeDefined();
    const b = await ok<{ id: string }>('book', {
      booking: { page: page.id, start: first?.start, name: 'Ann Lee', email: 'ann@lee.example' },
    });
    expect(await ok<unknown[]>('bookings', { status: 'confirmed' })).toHaveLength(1);
    await ok('rescheduleBooking', { id: b.id, start: second?.start });
    expect((await call('rescheduleBooking', { id: b.id, start: 'soon' })).status).toBe(400);
    expect(await ok('cancelBooking', { id: b.id, reason: 'Ill' })).toMatchObject({
      status: 'cancelled',
    });
    expect(await ok('bookings', { status: 'cancelled', days: 30 })).toHaveLength(1);
    await ok('updateBookingPage', { id: page.id, patch: { active: false } });
    expect(await ok('publishBookingPages')).toEqual({ live: false });
    expect(await ok('calendarFeeds')).toEqual([]);
    expect(await ok('saveCalendarFeeds', { urls: ['https://cal.example/basic.ics'] })).toEqual([
      'https://cal.example/basic.ics',
    ]);
    expect((await call('saveCalendarFeeds', { urls: 'x' })).status).toBe(400);
    saveRelayConnection(ctx, relay);
    expect((await ok<{ address: string }>('bookingPage', { id: page.id })).address).toContain(
      `/book/${page.slug}`,
    );
    await ok('deleteBookingPage', { id: page.id });
  });

  it('response targets and late tickets', async () => {
    const { ok, call } = await owner();
    const policy = await ok<Record<string, { firstResponseHours: number }>>('servicePolicy');
    expect(policy.urgent?.firstResponseHours).toBe(1);
    const next = { ...policy, low: { firstResponseHours: 48, resolutionHours: 200 } };
    expect(await ok('saveServicePolicy', { policy: next })).toMatchObject({
      low: { firstResponseHours: 48 },
    });
    expect(Array.isArray(await ok('lateTickets'))).toBe(true);
    const bad = { ...policy, low: { firstResponseHours: 10, resolutionHours: 1 } };
    expect((await call('saveServicePolicy', { policy: bad })).status).toBe(400);
  });

  it('ticket assignment rules and merging tickets', async () => {
    const { ok, call, ctx, base } = await owner();
    const me = ctx.db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string };
    expect(await ok('ticketRules')).toEqual([]);
    expect(
      await ok('saveTicketRules', { rules: [{ words: ['refund'], userIds: [me.id] }] }),
    ).toEqual([{ words: ['refund'], userIds: [me.id] }]);
    expect((await call('saveTicketRules', { rules: [{ userIds: ['nobody'] }] })).status).toBe(400);
    const a = await ok<{ id: string; assignee: string | null }>('createTicket', {
      ticket: { subject: 'Refund please', email: 'zoe@mail.example' },
    });
    expect(a.assignee).not.toBeNull();
    const b = await ok<{ id: string }>('createTicket', {
      ticket: { subject: 'Again', email: 'zoe@mail.example' },
    });
    const c = await ok<{ id: string }>('createTicket', { ticket: { subject: 'Other' } });
    expect((await call('mergeTickets', { primaryId: a.id, duplicateId: a.id })).status).toBe(400);
    expect((await call('mergeTickets', { primaryId: a.id, duplicateId: c.id })).status).toBe(409);
    expect(await ok('mergeTickets', { primaryId: a.id, duplicateId: b.id })).toMatchObject({
      id: a.id,
    });
    expect(
      await ok('mergeTickets', { primaryId: a.id, duplicateId: c.id, force: true }),
    ).toMatchObject({ id: a.id });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('saveTicketRules', { rules: [] })).toBe(403);
    expect(await staff('ticketRules')).toBe(200);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('mergeTickets', { primaryId: a.id, duplicateId: c.id })).toBe(403);
  });

  it('equipment: add, list, change, link to a ticket, delete; viewers only look', async () => {
    const { ok, call, ctx, base } = await owner();
    const a = await ok<{ id: string; name: string }>('createAsset', {
      asset: { name: 'Shop till', kind: 'other', serial: 'T-1', renewsOn: '2027-01-01' },
    });
    expect(await ok<unknown[]>('assets', { search: 'T-1' })).toHaveLength(1);
    expect(await ok('updateAsset', { id: a.id, patch: { status: 'in_repair' } })).toMatchObject({
      status: 'in_repair',
    });
    expect((await call('createAsset', { asset: { name: '' } })).status).toBe(400);
    const t = await ok<{ id: string }>('createTicket', { ticket: { subject: 'Till is stuck' } });
    expect(await ok('linkTicketAsset', { ticketId: t.id, assetId: a.id })).toMatchObject({
      assetId: a.id,
    });
    const one = await ok<{ tickets: { id: string }[] }>('asset', { id: a.id });
    expect(one.tickets.map((x) => x.id)).toEqual([t.id]);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('linkTicketAsset', { ticketId: t.id })).toBe(200);
    expect(await staff('deleteAsset', { id: a.id })).toBe(403);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('assets')).toBe(200);
    expect(await viewer('createAsset', { asset: { name: 'X' } })).toBe(403);
    expect(await viewer('linkTicketAsset', { ticketId: t.id, assetId: a.id })).toBe(403);
    await ok('deleteAsset', { id: a.id });
    expect(await ok('assets')).toEqual([]);
  });

  it('customer portal: links made, emailed and stopped', async () => {
    const sent: unknown[] = [];
    const email: EmailTransport = {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p1' });
      },
    };
    const { ok, call, ids, ctx } = await owner({ channels: { email } });
    const made = await ok<{ link: { id: string }; live: boolean }>('createPortalLink', {
      contactId: ids.ann,
      days: 7,
    });
    expect(made.live).toBe(false);
    expect(await ok<unknown[]>('portalLinks', { contactId: ids.ann })).toHaveLength(1);
    expect(await ok('revokePortalLink', { id: made.link.id })).toMatchObject({
      revokedAt: expect.any(String) as unknown,
    });
    expect((await call('sendPortalLink', { contactId: ids.ann })).status).toBe(400); // no address yet
    saveRelayConnection(ctx, relay);
    expect(await ok('sendPortalLink', { contactId: ids.ann })).toMatchObject({ status: 'sent' });
    expect(sent).toHaveLength(1);
    const noMail = await owner();
    expect((await noMail.call('sendPortalLink', { contactId: noMail.ids.ann })).status).toBe(409);
  });

  it('time: log, timesheet, prepaid hours, bill once, who may change it', async () => {
    const { ok, call, ctx, base } = await owner();
    const co = await ok<{ id: string }>('createCompany', { company: { name: 'Acme' } });
    const ticket = await ok<{ id: string }>('createTicket', {
      ticket: { subject: 'Printer', channel: 'manual', companyId: co.id },
    });
    const entry = await ok<{ id: string; companyId: string }>('logTime', {
      entry: { ticketId: ticket.id, minutes: 90, note: 'Fixed' },
    });
    expect(entry.companyId).toBe(co.id);
    const week = await ok<{ billableMinutes: number; entries: { canChange: boolean }[] }>(
      'timesheet',
    );
    expect(week.billableMinutes).toBe(90);
    expect(week.entries[0]?.canChange).toBe(true);
    expect(await ok<unknown[]>('timeEntries', { ticketId: ticket.id })).toHaveLength(1);
    await ok('addPrepaidHours', { block: { companyId: co.id, hours: 1 } });
    expect(await ok('hourBalances')).toMatchObject([{ leftMinutes: 0, unbilledMinutes: 30 }]);
    expect((await call('billTime', { companyId: co.id })).status).toBe(400); // no rate yet
    expect(await ok('saveHourlyRate', { rate: 60 })).toMatchObject({ rateCents: 6000 });
    expect(await ok('hourlyRate')).toMatchObject({ rateCents: 6000 });
    const inv = await ok<{ totalCents: number; status: string }>('billTime', { companyId: co.id });
    expect(inv).toMatchObject({ totalCents: 3000, status: 'draft' });
    expect((await call('billTime', { companyId: co.id })).status).toBe(409);
    expect((await call('deleteTimeEntry', { id: entry.id })).status).toBe(409);
    const other = await ok<{ id: string }>('logTime', { entry: { companyId: co.id, minutes: 5 } });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('logTime', { entry: { companyId: co.id, minutes: 5 } })).toBe(200);
    expect(await staff('updateTimeEntry', { id: other.id, patch: { minutes: 6 } })).toBe(403);
    expect(await staff('saveHourlyRate', { rate: 1 })).toBe(403);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('timesheet')).toBe(200);
    expect(await viewer('logTime', { entry: { companyId: co.id, minutes: 5 } })).toBe(403);
    expect(await viewer('billTime', { companyId: co.id })).toBe(403);
    await ok('updateTimeEntry', { id: other.id, patch: { minutes: 10 } });
    await ok('deleteTimeEntry', { id: other.id });
  });
});
