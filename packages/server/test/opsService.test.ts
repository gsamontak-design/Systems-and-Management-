import { describe, expect, it } from 'vitest';
import {
  receiveChatMessage,
  saveRelayConnection,
  saveSettings,
  type EmailTransport,
} from '@sam/core';
import { owner } from './kit.js';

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
      `/b/${page.slug}`,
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
});
