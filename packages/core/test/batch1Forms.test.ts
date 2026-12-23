import { describe, expect, it } from 'vitest';
import { subscribe, suppress } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { listTasks } from '../src/crm/activities.js';
import { createContact, findContactByEmail, getContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { getDeal, listDeals, updateDeal } from '../src/crm/deals.js';
import { saveEntryRules } from '../src/crm/entryRules.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { contactTimeline, recordEvent } from '../src/events/events.js';
import { createForm, formEmbedHtml, setFormArchived, updateForm } from '../src/forms/forms.js';
import {
  blockSender,
  decideHeldEntry,
  formState,
  listBlockedSenders,
  listHeldEntries,
  publishFormStates,
  receiveFormEntry,
  unblockSender,
} from '../src/forms/heldEntries.js';
import { receiveVisit, websiteTracking } from '../src/marketing/websiteVisits.js';
import { applyRelayItem, saveRelayConnection } from '../src/relay/relay.js';
import {
  availableSlots,
  bookingCancelLink,
  bookSlot,
  cancelBooking,
  createBookingPage,
  deleteBookingPage,
  getBooking,
  listBookings,
  moveBookingByToken,
  receiveRelayBooking,
  rescheduleBooking,
  sendBookingEmails,
  timesToMoveTo,
  updateBookingPage,
  bookingToChange,
} from '../src/service/booking.js';
import { sendBookingReminders } from '../src/service/bookingReminders.js';
import {
  getReviewSettings,
  listReviewRequests,
  saveReviewSettings,
  sendReviewRequests,
} from '../src/service/reviews.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const tasks = (ctx: Ctx) => listTasks(ctx).items;
const deals = (ctx: Ctx) => listDeals(ctx).items;
const EMAIL = { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' };

// The test clock starts on Thursday 3 December 2026 at midnight UTC.
function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
    publicBaseUrl: 'https://relay.example/s/site',
  });
  return ctx;
}
const form = (ctx: Ctx, extra: Record<string, unknown> = {}, fields: object[] = []) =>
  createForm(ctx, { id: 'ask', name: 'Ask us', fields: [EMAIL, ...fields], ...extra } as never);

let n = 0;
const send = (ctx: Ctx, fields: Record<string, string>, at = ctx.now()) =>
  receiveFormEntry(ctx, { formId: 'ask', fields, at, key: `k${String(n++)}` });

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('mailbox down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

describe('migration 60', () => {
  it('goes down and up again', () => {
    const db = openDatabase(':memory:');
    migrateUp(db, migrations);
    const has = () =>
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'held_entries'").get();
    expect(has()).toEqual({ n: 1 });
    migrateDown(db, migrations, 59);
    expect(has()).toEqual({ n: 0 });
    migrateUp(db, migrations);
    expect(has()).toEqual({ n: 1 });
  });
});

describe('forms that close', () => {
  it('after a number of entries, keeping the late one for a person', () => {
    const ctx = setup();
    const f = form(ctx, { closeAfter: 1, closedMessage: 'All full!' });
    expect(formState(ctx, f)).toMatchObject({ closed: false, left: 1, entries: 0 });
    expect(send(ctx, { email: 'a@mail.example' })).not.toBeNull();
    expect(formState(ctx, f)).toMatchObject({ closed: true, left: 0, message: 'All full!' });
    expect(send(ctx, { email: 'b@mail.example' })).toBeNull();
    expect(findContactByEmail(ctx, 'b@mail.example')).toBeNull();
    const [held] = listHeldEntries(ctx);
    expect(held).toMatchObject({ reason: 'closed', email: 'b@mail.example', formName: 'Ask us' });
    decideHeldEntry(ctx, held?.id ?? '', true);
    expect(findContactByEmail(ctx, 'b@mail.example')).not.toBeNull();
    expect(listHeldEntries(ctx)).toEqual([]);
    expect(() => {
      decideHeldEntry(ctx, held?.id ?? '', true);
    }).toThrow('not found');
  });

  it('after a day in business time, counting when it was sent and not when it arrived', () => {
    const ctx = setup();
    const f = form(ctx, { closeOn: '2026-12-03' });
    expect(formState(ctx, f).closesAt).toBe('2026-12-04T00:00:00.000Z');
    const intime = ctx.now();
    ctx.advance(2 * DAY);
    expect(send(ctx, { email: 'a@mail.example' }, intime)).not.toBeNull();
    expect(send(ctx, { email: 'b@mail.example' })).toBeNull();
  });

  it('tells the relay, also an old one that does not know about it', async () => {
    const ctx = setup();
    await expect(publishFormStates(ctx)).rejects.toThrow('not connected');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    form(ctx, { closeAfter: 5 });
    createForm(ctx, { id: 'open', name: 'Open', fields: [EMAIL] } as never);
    createForm(ctx, { id: 'old', name: 'Old', fields: [EMAIL] } as never);
    setFormArchived(ctx, 'old', true);
    const bodies: string[] = [];
    const answer = (status: number) =>
      ((_u: string, init: RequestInit) => {
        bodies.push(init.body as string);
        return Promise.resolve(new Response('{}', { status }));
      }) as unknown as typeof fetch;
    expect(await publishFormStates(ctx, answer(200))).toEqual({ forms: 2 });
    const { forms } = JSON.parse(bodies[0] ?? '') as { forms: { id: string; left: number }[] };
    expect(forms.map((f) => [f.id, f.left]).sort()).toEqual([
      ['ask', 5],
      ['old', 0],
    ]);
    await expect(publishFormStates(ctx, answer(404))).resolves.toBeDefined();
    await expect(publishFormStates(ctx, answer(500))).rejects.toThrow('500');
  });
});

describe('entries that wait for a person', () => {
  it('blocks an address or a whole domain without making work', () => {
    const ctx = setup();
    form(ctx);
    expect(blockSender(ctx, ' @Spam.example ')).toBe('spam.example');
    blockSender(ctx, 'bad@mail.example');
    expect(() => blockSender(ctx, 'not an address')).toThrow('address to block');
    expect(send(ctx, { email: 'x@spam.example' })).toBeNull();
    expect(send(ctx, { email: 'BAD@mail.example' })).toBeNull();
    expect(send(ctx, { email: 'good@mail.example' })).not.toBeNull();
    expect(listHeldEntries(ctx).map((h) => h.reason)).toEqual(['blocked', 'blocked']);
    expect(tasks(ctx)).toEqual([]);
    unblockSender(ctx, 'spam.example');
    expect(listBlockedSenders(ctx).map((b) => b.address)).toEqual(['bad@mail.example']);
    expect(send(ctx, { email: 'x@spam.example' })).not.toBeNull();
  });

  it('holds what was sent too fast or is incomplete, with one task for all of them', () => {
    const ctx = setup();
    form(ctx, {}, [{ key: 'size', label: 'Size', type: 'select', options: ['S', 'M'] }]);
    expect(send(ctx, { email: 'a@mail.example', _took: '300' })).toBeNull();
    expect(send(ctx, { email: 'a@mail.example', _took: 'x' })).toBeNull();
    expect(send(ctx, { email: 'b@mail.example', size: 'XXL', _took: '9000' })).toBeNull();
    expect(send(ctx, { size: 'M' })).toBeNull();
    const held = listHeldEntries(ctx);
    expect(held.map((h) => h.reason).sort()).toEqual([
      'incomplete',
      'incomplete',
      'too_fast',
      'too_fast',
    ]);
    expect(tasks(ctx)).toHaveLength(1);
    const nobody = held.find((h) => h.email === null);
    expect(nobody?.answers).toEqual([{ question: 'Size', answer: 'M' }]);
    expect(() => {
      decideHeldEntry(ctx, nobody?.id ?? '', true);
    }).toThrow('no email address');
    // An odd answer is no reason to lose the person.
    const odd = held.find((h) => h.email === 'b@mail.example');
    decideHeldEntry(ctx, odd?.id ?? '', true);
    expect(findContactByEmail(ctx, 'b@mail.example')).not.toBeNull();
    decideHeldEntry(ctx, nobody?.id ?? '', false);
    expect(
      ctx.db.prepare("SELECT fields FROM held_entries WHERE decision = 'thrown_away'").get(),
    ).toEqual({ fields: '{}' });
  });

  it('is saved once when it arrives twice', () => {
    const ctx = setup();
    form(ctx);
    const entry = {
      formId: 'ask',
      fields: { email: 'a@mail.example' },
      at: ctx.now(),
      key: 'same',
    };
    const first = receiveFormEntry(ctx, entry);
    blockSender(ctx, 'mail.example');
    expect(receiveFormEntry(ctx, entry)?.id).toBe(first?.id);
    const other = { ...entry, key: 'held' };
    receiveFormEntry(ctx, other);
    receiveFormEntry(ctx, other);
    expect(listHeldEntries(ctx)).toHaveLength(1);
  });

  it('is in a copy of someone’s data, and goes when they are erased', () => {
    const ctx = setup();
    form(ctx);
    const c = createContact(ctx, { email: 'a@mail.example' });
    send(ctx, { email: 'a@mail.example', _took: '1' });
    send(ctx, { email: 'b@mail.example', _took: '1' });
    expect(JSON.stringify(exportContactData(ctx, c.id))).toContain('formEntriesWaiting');
    eraseContact(ctx, c.id, 'a@mail.example');
    expect(listHeldEntries(ctx).map((h) => h.email)).toEqual(['b@mail.example']);
  });
});

describe('questions with several answers', () => {
  const flowers = { key: 'likes', label: 'Likes', type: 'choices', options: ['Rose', 'Tulip'] };

  it('are kept together, and can add to what is known', () => {
    const ctx = setup();
    defineCustomField(ctx, { objectType: 'contact', key: 'likes', label: 'Likes', type: 'text' });
    form(ctx, {}, [{ ...flowers, saveTo: 'custom.likes', addTo: true }]);
    send(ctx, { email: 'a@mail.example', 'likes[]': 'Rose' });
    send(ctx, { email: 'a@mail.example', 'likes[]': 'Rose\nTulip' });
    expect(findContactByEmail(ctx, 'a@mail.example')?.custom.likes).toBe('Rose, Tulip');
    // Leaving it empty takes nothing away.
    send(ctx, { email: 'a@mail.example' });
    expect(findContactByEmail(ctx, 'a@mail.example')?.custom.likes).toBe('Rose, Tulip');
    // A made-up answer waits for a person.
    expect(send(ctx, { email: 'a@mail.example', 'likes[]': 'Rose\nHack' })).toBeNull();
  });

  it('show another question when one of the answers is ticked, on several pages', () => {
    const ctx = setup();
    const f = form(ctx, {}, [
      { ...flowers, required: true, newPage: true },
      {
        key: 'colour',
        label: 'Colour',
        type: 'text',
        required: true,
        showIf: { field: 'likes', is: 'Tulip' },
      },
    ]);
    expect(send(ctx, { email: 'a@mail.example', 'likes[]': 'Rose' })).not.toBeNull();
    expect(send(ctx, { email: 'a@mail.example', 'likes[]': 'Rose\nTulip' })).toBeNull();
    const html = formEmbedHtml(f, 'https://relay.example/s/x');
    expect(html.match(/<div data-sam-step/g)).toHaveLength(2);
    expect(html).toContain('name="likes[]"');
    expect(html).toContain('<legend>');
  });

  it('cannot be saved where only one answer fits', () => {
    const ctx = setup();
    defineCustomField(ctx, { objectType: 'contact', key: 'age', label: 'Age', type: 'number' });
    expect(() => form(ctx, {}, [{ ...flowers, saveTo: 'custom.age' }])).toThrow();
    expect(() => form(ctx, {}, [{ ...flowers, options: [] }])).toThrow();
  });
});

describe('deal questions', () => {
  const ask = [
    { key: 'need', label: 'What for?', type: 'text', saveTo: 'deal.name' },
    { key: 'budget', label: 'Budget', type: 'number', saveTo: 'deal.amount' },
  ];

  it('make a deal, then fill the gaps of the open one', () => {
    const ctx = setup();
    const pipelineId = ensureDefaultPipeline(ctx).id;
    defineCustomField(ctx, { objectType: 'deal', key: 'place', label: 'Place', type: 'text' });
    form(ctx, { deal: { pipelineId } }, [
      ...ask,
      { key: 'place', label: 'Place', type: 'text', saveTo: 'deal.custom.place' },
    ]);
    send(ctx, { email: 'a@mail.example', need: 'Wedding' });
    const [deal] = deals(ctx);
    expect(deal).toMatchObject({ name: 'Wedding: a@mail.example', amountCents: null });
    send(ctx, { email: 'a@mail.example', need: 'Party', budget: '1250.50', place: 'Barn' });
    send(ctx, { email: 'a@mail.example', budget: '9', place: 'Tent' });
    expect(deals(ctx)).toHaveLength(1);
    expect(getDeal(ctx, deal?.id ?? '')).toMatchObject({
      amountCents: 125050,
      custom: { place: 'Barn' },
    });
    updateDeal(ctx, deal?.id ?? '', { name: 'Kept' });
  });

  it('need a pipeline and answers that fit; a deal that will not save becomes a task', () => {
    const ctx = setup();
    const pipelineId = ensureDefaultPipeline(ctx).id;
    expect(() => form(ctx, {}, ask)).toThrow('choose a pipeline');
    expect(() => form(ctx, { deal: { pipelineId: 'gone' } })).toThrow('does not exist');
    const bad = (f: object) => () => form(ctx, { deal: { pipelineId } }, [f]);
    expect(bad({ ...ask[1], type: 'text' })).toThrow('must ask for a number');
    expect(bad({ ...ask[0], saveTo: 'deal.custom.nope' })).toThrow('unknown deal field');
    form(ctx, { deal: { pipelineId } }, ask);
    ctx.db.exec("UPDATE forms SET definition = json_set(definition, '$.deal.pipelineId', 'gone')");
    expect(send(ctx, { email: 'a@mail.example', need: 'Wedding' })).not.toBeNull();
    expect(deals(ctx)).toEqual([]);
    expect(tasks(ctx)[0]?.title).toContain('Add the deal from the form');
  });

  it('leaves the rest of a form alone when it is changed', () => {
    const ctx = setup();
    const pipelineId = ensureDefaultPipeline(ctx).id;
    form(ctx, { deal: { pipelineId }, closeAfter: 3 }, ask);
    expect(updateForm(ctx, 'ask', { name: 'New' })).toMatchObject({
      closeAfter: 3,
      deal: { pipelineId },
    });
    expect(updateForm(ctx, 'ask', { closeAfter: null })).toMatchObject({ closeAfter: null });
  });
});

describe('entry rules for people who arrive by themselves', () => {
  it('keep them and ask the team for what is missing', () => {
    const ctx = setup();
    form(ctx);
    saveEntryRules(ctx, { contact: { lead: ['phone'], subscriber: ['phone'] }, company: [] });
    send(ctx, { email: 'a@mail.example' });
    const page = createBookingPage(ctx, { title: 'Call', durationMinutes: 30 });
    bookSlot(ctx, {
      page: page.id,
      start: availableSlots(ctx, page.id)[0]?.start ?? '',
      name: 'Bo',
      email: 'b@mail.example',
    });
    expect(findContactByEmail(ctx, 'a@mail.example')).not.toBeNull();
    const titles = tasks(ctx)
      .map((t) => t.title)
      .sort();
    expect(titles).toEqual([
      'Fill in the missing details of Bo',
      'Fill in the missing details of a@mail.example',
    ]);
  });
});

const booking = (ctx: Ctx, page: string, start: string, who = 'ann') =>
  bookSlot(ctx, { page, start, name: who, email: `${who}@mail.example` });
const tokenOf = (ctx: Ctx, id: string) =>
  (bookingCancelLink(ctx, getBooking(ctx, id)) ?? '').split('/b/')[1] ?? '';

describe('classes and daily limits', () => {
  it('fill a class up to its places and no further', () => {
    const ctx = setup();
    const p = createBookingPage(ctx, { title: 'Yoga', durationMinutes: 60, capacity: 2 });
    const first = availableSlots(ctx, p.id)[0];
    expect(first?.left).toBe(2);
    const start = first?.start ?? '';
    const a = booking(ctx, p.id, start, 'ann');
    expect(booking(ctx, p.id, start, 'ann').id).toBe(a.id); // Pressed twice: one place.
    expect(availableSlots(ctx, p.id)[0]?.left).toBe(1);
    booking(ctx, p.id, start, 'bo');
    expect(() => booking(ctx, p.id, start, 'cy')).toThrow('no longer free');
    // Told online it was theirs: kept, and the team hears about it.
    receiveRelayBooking(ctx, { slug: 'yoga', start, name: 'Cy', email: 'cy@mail.example' }, 'r1');
    expect(listBookings(ctx).filter((b) => b.clash)).toHaveLength(1);
    // Another page can't use the class's time.
    const other = createBookingPage(ctx, { title: 'Call', durationMinutes: 60 });
    expect(() => booking(ctx, other.id, start, 'di')).toThrow('no longer free');
  });

  it('stop a day once it has all its bookings', () => {
    const ctx = setup();
    const p = createBookingPage(ctx, { title: 'Call', durationMinutes: 60, dailyLimit: 1 });
    const slots = availableSlots(ctx, p.id);
    const today = slots.filter((s) => s.start.startsWith(slots[0]?.start.slice(0, 10) ?? '-'));
    const b = booking(ctx, p.id, today[0]?.start ?? '');
    expect(() => booking(ctx, p.id, today[1]?.start ?? '', 'bo')).toThrow('no longer free');
    // Its own booking may still move within the day.
    expect(rescheduleBooking(ctx, b.id, today[2]?.start ?? '').startsAt).toBe(today[2]?.start);
    cancelBooking(ctx, b.id);
    expect(booking(ctx, p.id, today[1]?.start ?? '', 'bo').status).toBe('confirmed');
    expect(updateBookingPage(ctx, p.id, { dailyLimit: null }).dailyLimit).toBeNull();
  });
});

describe('moving a booking from the customer’s link', () => {
  it('goes only to a free time, and sends a new invitation', async () => {
    const ctx = setup();
    const p = createBookingPage(ctx, { title: 'Call', durationMinutes: 60 });
    const [s1, s2, s3] = availableSlots(ctx, p.id).map((s) => s.start);
    const b = booking(ctx, p.id, s1 ?? '');
    booking(ctx, p.id, s2 ?? '', 'bo');
    const token = tokenOf(ctx, b.id);
    const mail = mailbox();
    await sendBookingEmails(ctx, mail);
    expect(() => moveBookingByToken(ctx, token, s2 ?? '')).toThrow('just taken');
    expect(moveBookingByToken(ctx, 'forged', s3 ?? '')).toBeNull();
    expect(moveBookingByToken(ctx, token, s3 ?? '')?.startsAt).toBe(s3);
    mail.sent.length = 0;
    await sendBookingEmails(ctx, mail);
    expect(mail.sent.map((m) => m.subject)).toEqual(['Updated: Call with Bloom']);
    expect(mail.sent[0]?.calendar?.content).toContain('SEQUENCE:1');
    updateBookingPage(ctx, p.id, { active: false });
    expect(timesToMoveTo(ctx, getBooking(ctx, b.id))).toEqual([]);
    cancelBooking(ctx, b.id);
    expect(bookingToChange(ctx, token)).toBeNull();
  });

  it('keeps the old time and asks a person when the relay’s time is gone', () => {
    const ctx = setup();
    const p = createBookingPage(ctx, { title: 'Call', durationMinutes: 60 });
    const [s1, s2, s3] = availableSlots(ctx, p.id).map((s) => s.start);
    const b = booking(ctx, p.id, s1 ?? '');
    booking(ctx, p.id, s2 ?? '', 'bo');
    const token = tokenOf(ctx, b.id);
    receiveRelayBooking(ctx, { move: token, start: s2 }, 'm1');
    receiveRelayBooking(ctx, { move: token, start: 'rubbish' }, 'm2');
    receiveRelayBooking(ctx, { move: 'forged', start: s3 }, 'm3');
    expect(getBooking(ctx, b.id).startsAt).toBe(s1);
    expect(tasks(ctx).filter((t) => t.title.includes('wants to move'))).toHaveLength(2);
    receiveRelayBooking(ctx, { move: token, start: s3 }, 'm4');
    expect(getBooking(ctx, b.id).startsAt).toBe(s3);
  });
});

describe('booking reminders', () => {
  const texts = (fail = false) => {
    const sent: string[] = [];
    return {
      sent,
      send: (m: { to: string }) => {
        if (fail) return Promise.reject(new Error('Twilio said no'));
        sent.push(m.to);
        return Promise.resolve({ providerMessageId: 't1' });
      },
    };
  };
  const due = (by: 'email' | 'text' | 'both') => {
    const ctx = setup();
    const p = createBookingPage(ctx, {
      title: 'Call',
      durationMinutes: 60,
      remindMinutes: 60,
      remindBy: by,
    });
    const start = availableSlots(ctx, p.id)[0]?.start ?? '';
    const b = booking(ctx, p.id, start);
    const wait = Date.parse(start) - ctx.now().getTime() - HOUR;
    return { ctx, p, b, wait };
  };

  it('go once, before the time, and again after a move', async () => {
    const { ctx, b, wait } = due('email');
    const mail = mailbox();
    const run = () => sendBookingReminders(ctx, { email: mail, sms: null });
    expect(await run()).toEqual({ sent: 0, failed: 0 });
    ctx.advance(wait);
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(await run()).toEqual({ sent: 0, failed: 0 });
    expect(mail.sent[0]).toMatchObject({
      to: 'ann@mail.example',
      subject: 'Reminder: Call with Bloom',
    });
    expect(mail.sent[0]?.text).toContain('/b/');
    const next = availableSlots(ctx, b.pageId ?? '').find(
      (s) => Date.parse(s.start) > ctx.now().getTime() + DAY,
    );
    rescheduleBooking(ctx, b.id, next?.start ?? '');
    ctx.advance(Date.parse(next?.start ?? '') - ctx.now().getTime() - HOUR / 2);
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(
      contactTimeline(ctx, b.contactId ?? '').items.filter((e) => e.type === 'booking.reminded'),
    ).toHaveLength(2);
  });

  it('skip what was booked after the reminder was due', async () => {
    const ctx = setup();
    const p = createBookingPage(ctx, { title: 'Call', durationMinutes: 60, remindMinutes: 10080 });
    booking(ctx, p.id, availableSlots(ctx, p.id)[0]?.start ?? '');
    const mail = mailbox();
    await sendBookingReminders(ctx, { email: mail, sms: null });
    expect(mail.sent).toEqual([]);
  });

  it('text only people who agreed, and email the rest', async () => {
    const { ctx, b, wait } = due('text');
    ctx.advance(wait);
    const mail = mailbox();
    const sms = texts();
    await sendBookingReminders(ctx, { email: mail, sms });
    expect([sms.sent.length, mail.sent.length]).toEqual([0, 1]); // No phone, no yes.

    const yes = due('text');
    yes.ctx.db
      .prepare('UPDATE contacts SET phone = ? WHERE id = ?')
      .run('+447700900123', yes.b.contactId);
    subscribe(yes.ctx, yes.b.contactId ?? '', { channel: 'sms', basis: 'consent', source: 'form' });
    yes.ctx.advance(yes.wait);
    const sms2 = texts();
    const mail2 = mailbox();
    await sendBookingReminders(yes.ctx, { email: mail2, sms: sms2 });
    expect([sms2.sent, mail2.sent.length]).toEqual([['+447700900123'], 0]);
    expect(b.id).not.toBe('');

    const both = due('both');
    both.ctx.db
      .prepare('UPDATE contacts SET phone = ? WHERE id = ?')
      .run('+447700900123', both.b.contactId);
    subscribe(both.ctx, both.b.contactId ?? '', {
      channel: 'sms',
      basis: 'consent',
      source: 'form',
    });
    both.ctx.advance(both.wait);
    expect(await sendBookingReminders(both.ctx, { email: null, sms: texts() })).toEqual({
      sent: 1,
      failed: 0,
    });

    const down = due('text');
    down.ctx.db
      .prepare('UPDATE contacts SET phone = ? WHERE id = ?')
      .run('+447700900123', down.b.contactId);
    subscribe(down.ctx, down.b.contactId ?? '', {
      channel: 'sms',
      basis: 'consent',
      source: 'form',
    });
    down.ctx.advance(down.wait);
    const mail3 = mailbox();
    await sendBookingReminders(down.ctx, { email: mail3, sms: texts(true) });
    expect(mail3.sent).toHaveLength(1);
  });

  it('say why one did not go, and try again', async () => {
    const { ctx, b, wait } = due('email');
    ctx.advance(wait);
    const run = (email: EmailTransport | null) => sendBookingReminders(ctx, { email, sms: null });
    expect(await run(null)).toEqual({ sent: 0, failed: 1 });
    expect(getBooking(ctx, b.id).remindError).toContain('Connect your mailbox');
    await run(mailbox(true));
    expect(getBooking(ctx, b.id).remindError).toBe('mailbox down');
    expect(await run(mailbox())).toEqual({ sent: 1, failed: 0 });
    expect(getBooking(ctx, b.id).remindError).toBeNull();

    const blocked = due('email');
    suppress(blocked.ctx, 'email', 'ann@mail.example', 'hard_bounce');
    blocked.ctx.advance(blocked.wait);
    expect(await sendBookingReminders(blocked.ctx, { email: mailbox(), sms: null })).toEqual({
      sent: 0,
      failed: 1,
    });
  });
});

describe('review requests', () => {
  const settings = { on: true, url: 'https://g.example/review', after: 'survey', waitDays: 1 };
  const done = (ctx: Ctx, contactId: string, score: number) =>
    recordEvent(ctx, {
      type: 'survey.answered',
      contactId,
      source: 'system',
      properties: { score },
    });

  it('ask happy and unhappy customers alike, once, with the same link', async () => {
    const ctx = setup();
    const old = createContact(ctx, { email: 'old@mail.example' });
    done(ctx, old.id, 5);
    ctx.advance(1000);
    expect(getReviewSettings(ctx)).toBeNull();
    const mail = mailbox();
    expect(await sendReviewRequests(ctx, mail)).toEqual({ sent: 0, failed: 0 });
    saveReviewSettings(ctx, settings);
    const happy = createContact(ctx, { email: 'happy@mail.example', firstName: 'Hap' });
    const sad = createContact(ctx, { email: 'sad@mail.example' });
    done(ctx, happy.id, 5);
    done(ctx, sad.id, 1);
    await sendReviewRequests(ctx, mail);
    expect(mail.sent).toEqual([]); // Not before the wait is over.
    ctx.advance(DAY);
    expect(await sendReviewRequests(ctx, mail)).toEqual({ sent: 2, failed: 0 });
    expect(mail.sent.map((m) => m.to).sort()).toEqual(['happy@mail.example', 'sad@mail.example']);
    for (const m of mail.sent) expect(m.text).toContain('https://g.example/review');
    done(ctx, happy.id, 5);
    ctx.advance(2 * DAY);
    expect(await sendReviewRequests(ctx, mail)).toEqual({ sent: 0, failed: 0 });
    expect(listReviewRequests(ctx).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('have no way to pick people by score, and need a safe link', () => {
    const ctx = setup();
    expect(() => saveReviewSettings(ctx, { ...settings, minScore: 9 })).toThrow('review settings');
    expect(() => saveReviewSettings(ctx, { ...settings, url: 'javascript:alert(1)' })).toThrow();
    const first = saveReviewSettings(ctx, settings);
    ctx.advance(DAY);
    expect(saveReviewSettings(ctx, { ...settings, waitDays: 3 }).since).toBe(first.since);
    expect(saveReviewSettings(ctx, { ...settings, after: 'job' }).since).not.toBe(first.since);
  });

  it('try again after a failure, and respect blocked addresses', async () => {
    const ctx = setup();
    saveReviewSettings(ctx, { ...settings, waitDays: 0 });
    const a = createContact(ctx, { email: 'a@mail.example' });
    const b = createContact(ctx, { email: 'b@mail.example' });
    suppress(ctx, 'email', 'b@mail.example', 'hard_bounce');
    done(ctx, a.id, 3);
    done(ctx, b.id, 3);
    expect(await sendReviewRequests(ctx, mailbox(true))).toEqual({ sent: 0, failed: 1 });
    expect(await sendReviewRequests(ctx, mailbox())).toEqual({ sent: 1, failed: 0 });
    expect(
      listReviewRequests(ctx)
        .map((r) => r.status)
        .sort(),
    ).toEqual(['sent', 'suppressed']);
  });
});

describe('website visits', () => {
  const visitor = 'abcdef0123456789';
  const visit = (ctx: Ctx, data: object, key: string) => {
    receiveVisit(
      ctx,
      { visitor, url: 'https://bloom.example/roses?token=secret', title: ' Roses ', ...data },
      { key, at: ctx.now() },
    );
  };

  it('belong to nobody until a form is sent', () => {
    const ctx = setup();
    form(ctx);
    expect(websiteTracking(ctx)).toEqual({
      code: null,
      codeOwnBanner: null,
      lastVisit: null,
      visits: 0,
    });
    visit(ctx, {}, 'v1');
    expect(ctx.db.prepare('SELECT count(*) AS n FROM contacts').get()).toEqual({ n: 0 });
    expect(websiteTracking(ctx)).toMatchObject({
      visits: 1,
      lastVisit: { url: 'https://bloom.example/roses' },
    });
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM events').all())).not.toContain('secret');
    send(ctx, { email: 'a@mail.example', _visitor: visitor });
    const a = findContactByEmail(ctx, 'a@mail.example')?.id ?? '';
    const types = () => contactTimeline(ctx, a).items.map((e) => e.type);
    expect(types()).toContain('page.viewed');
    // Someone else on the same computer doesn't take the visits over.
    send(ctx, { email: 'b@mail.example', _visitor: visitor });
    expect(findContactByEmail(ctx, 'b@mail.example')).not.toBeNull();
    expect(types()).toContain('page.viewed');
    send(ctx, { email: 'c@mail.example', _visitor: '<bad>' });
    expect(getContact(ctx, a).email).toBe('a@mail.example');
  });

  it('are checked, whatever the relay says', () => {
    const ctx = setup();
    for (const bad of [
      { visitor: 'x' },
      { url: 'javascript:1' },
      { url: 'nope' },
      { visitor: 5 },
    ]) {
      expect(() => {
        visit(ctx, bad, 'v');
      }).toThrow('Not a page visit');
    }
    expect(() => {
      receiveVisit(ctx, null, { key: 'v', at: ctx.now() });
    }).toThrow('Not a page visit');
    // Unsealed, so not from our own relay page: ignored.
    expect(() => {
      applyRelayItem(ctx, 'site', {
        id: 1,
        at: ctx.now().toISOString(),
        kind: 'visit',
        data: '{}',
      });
    }).toThrow('Not a sealed relay item');
    expect(websiteTracking(ctx).visits).toBe(0);
  });

  it('come with a line to paste', () => {
    const ctx = setup();
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    const t = websiteTracking(ctx);
    expect(t.code).toMatch(
      /^<script src="https:\/\/relay\.example\/s\/[^"]+\/track\.js" async><\/script>$/,
    );
    expect(t.codeOwnBanner).toContain('data-consent="website"');
  });
});

it('a deleted booking page leaves its bookings without times to move to', () => {
  const ctx = setup();
  const p = createBookingPage(ctx, { title: 'Call', durationMinutes: 60 });
  const b = booking(ctx, p.id, availableSlots(ctx, p.id)[0]?.start ?? '');
  deleteBookingPage(ctx, p.id);
  expect(timesToMoveTo(ctx, getBooking(ctx, b.id))).toEqual([]);
  expect(bookingCancelLink(ctx, getBooking(ctx, b.id))).toContain('/b/');
});
