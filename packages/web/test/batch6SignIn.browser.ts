import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { availableSlots, bookSlot, createContact, createGathering, saveSettings } from '@sam/core';
import { CLOUD, calDavFake, googleFake, ZOOM, zoomFake } from '../../core/test/fakeCalendars.js';
import { GOOGLE_APP, json, MICROSOFT_APP, outsideWorld } from '../../core/test/fakeOutsideWorld.js';
import { startHarness, type Harness } from './harness.js';

const world = outsideWorld(() => new Date());
const google = googleFake(world);
const zoom = zoomFake(world);
const cloud = calDavFake(world);
world.handlers.push((url) => {
  const file = {
    id: 'f1',
    name: 'Garden plan.txt',
    mimeType: 'text/plain',
    webViewLink: 'https://drive.google.com/f1',
  };
  if (url.pathname.startsWith('/drive/v3/files')) {
    if (url.searchParams.get('alt') === 'media') return new Response('hello');
    return json(url.pathname.endsWith('/files') ? { files: [file] } : file);
  }
  if (url.host !== 'admin.googleapis.com') return undefined;
  return url.pathname.endsWith('/groups')
    ? json({ groups: [{ id: 'g', name: 'Everyone' }] })
    : json({ members: [{ type: 'USER', email: 'dee@bloom.example' }] });
});

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ deps: { fetch: world.fetch } });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const field = (name: string | RegExp) => h.page.getByLabel(name);
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const form = (name: string) => h.page.getByRole('form', { name });
const fits = async () => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  // The lists of people on the Team screen were wider than a phone before; nothing else may be.
  const outside = await h.page.evaluate(() =>
    [...document.querySelectorAll('main *')]
      .filter((e) => e.closest('table') === null && e.getBoundingClientRect().right > 392)
      .map((e) => e.textContent),
  );
  expect(outside).toEqual([]);
};
const wide = () => h.page.setViewportSize({ width: 1400, height: 900 });
/** The person at Google's or Microsoft's own page, which opens in another tab. */
const agree = async (name: string) => {
  const link = h.page.getByRole('link', { name: `Open ${name}’s page` });
  await link.waitFor();
  const address = (await link.getAttribute('href')) ?? '';
  const back = await fetch(world.signIn(address, { sub: 'sam-1', email: 'sam@bloom.example' }));
  expect(await back.text()).toContain('Done');
};

describe('own Google and Microsoft accounts', () => {
  it('saves the app and connects an account for what was ticked', async () => {
    const { see } = h;
    await h.go('google-microsoft', 'Google and Microsoft');
    await h.shot('own-accounts-empty');
    await fits();
    await h.shot('own-accounts-empty-phone');
    await wide();
    await field('Client ID').fill('nonsense');
    await field('Client secret').fill(GOOGLE_APP.secret);
    await button('Save Google app').click();
    await see(/ends with \.apps\.googleusercontent\.com/);
    await field('Client ID').fill(GOOGLE_APP.clientId);
    await button('Save Google app').click();
    await see('Your app is saved');
    await field('Application (client) ID').fill(MICROSOFT_APP.clientId);
    await field('Directory (tenant) ID').fill(MICROSOFT_APP.tenant);
    await button('Save Microsoft app').click();
    await button('Change the Microsoft app').waitFor();
    for (const use of [/^Email: send/, /^Calendar: bookings/, /^Files: find/, /^Team: read/]) {
      await field(use).first().check();
    }
    await button('Sign in with Google').click();
    await agree('Google');
    await see('Connected.');
    await see('sam@bloom.example');
    await field(/Everyone who may change records may search/).waitFor();
    await h.shot('own-accounts');
    await fits();
    await h.shot('own-accounts-phone');
    await wide();
  });

  it('connects a mailbox with that sign-in, and tells Microsoft users about passwords', async () => {
    await h.go('settings', 'Settings');
    await button('Connect mailbox').click();
    await field('Email provider').selectOption('microsoft365');
    await h.see(/At the end of December 2026 Microsoft switches off/);
    await h.shot('mailbox-microsoft');
    await field('How SAM signs in').selectOption({ label: 'With Google, as sam@bloom.example' });
    await button('Connect mailbox').click();
    await h.see(/Sending as sam@bloom.example through/);
  });
});

describe('calendar, video links and files', () => {
  it('connects the calendar and Zoom, and offers both on a booking page', async () => {
    const { see } = h;
    saveSettings(h.app.ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'sam@bloom.example',
      postalAddress: '1 Main St, Town',
    });
    await h.go('bookings', 'Bookings');
    await field('Your Apple Account email').fill(CLOUD.user);
    await field('App password for the calendar').fill('wrong');
    await button('Show the calendars').click();
    await see(/app-specific password/);
    await field('App password for the calendar').fill(CLOUD.password);
    await button('Show the calendars').click();
    await field('Which one').waitFor();
    await h.shot('calendar-connect');
    await fits();
    await h.shot('calendar-connect-phone');
    await wide();
    await form('Connect your calendar')
      .getByLabel('Calendar')
      .first()
      .selectOption({ label: 'Google: sam@bloom.example' });
    await button('Show the calendars').click();
    await field('Which one').waitFor();
    await field('What the calendar shows').selectOption('name');
    await button('Use this calendar').click();
    await button('Check the calendar now').waitFor();
    expect(cloud.events.size).toBe(0);
    await field('Zoom Account ID').fill(ZOOM.accountId);
    await field('Zoom Client ID').fill(ZOOM.clientId);
    await field('Zoom Client secret').fill(ZOOM.secret);
    await button('Connect Zoom').click();
    await button('Disconnect Zoom').waitFor();
    await button('New booking page').click();
    await field('Name of the meeting').fill('Intro call');
    await field('New video link for each booking').selectOption({ label: 'Google Meet' });
    await h.shot('booking-page-video');
    await button('Save booking page').click();
    await h.page.locator('h1').filter({ hasText: 'Intro call' }).waitFor();
  });

  it('puts a booking in the calendar, and asks when it was moved there', async () => {
    const { ctx } = h.app;
    const page = ctx.db.prepare('SELECT id FROM booking_pages').pluck().get() as string;
    const slots = availableSlots(ctx, page);
    const [first, second] = [slots[0]?.start ?? '', slots[3]?.start ?? ''];
    bookSlot(ctx, { page, start: first, name: 'Kim Lee', email: 'kim@shop.example' });
    await h.go('bookings', 'Bookings');
    await button('Check the calendar now').click();
    await expect.poll(() => google.events.size).toBe(1);
    const [id = '', e = {}] = [...google.events][0] ?? [];
    expect(e.summary).toBe('Intro call: Kim Lee');
    google.events.set(id, { ...e, start: { dateTime: second } });
    await button('Check the calendar now').click();
    await expect
      .poll(() => ctx.db.prepare('SELECT asks FROM outside_events').pluck().get())
      .toBe('moved');
    await h.go('home', /./);
    await h.go('bookings', 'Bookings');
    await h.see('Changed in your calendar');
    await h.shot('calendar-asks');
    await fits();
    await h.shot('calendar-asks-phone');
    await wide();
    await button('Move it').click();
    await h.page.getByText('Changed in your calendar').waitFor({ state: 'detached' });
    expect(h.asked.at(-1)).toMatch(/They get an email/);
    expect(ctx.db.prepare('SELECT starts_at FROM bookings').pluck().get()).toBe(second);
  });

  it('takes who came from Zoom', async () => {
    const { ctx } = h.app;
    const g = createGathering(ctx, {
      name: 'Talk',
      startsAt: new Date(Date.now() - 7_200_000).toISOString(),
      onlineUrl: 'https://us02web.zoom.us/j/81234567890',
    });
    zoom.people = [{ name: 'Kim L' }];
    await h.go(`gatherings/${g.id}`, 'Talk');
    await button('Take who came from Zoom').click();
    await h.see(/gave no email address of a guest.*Kim L/);
    await h.shot('zoom-came');
  });

  it('finds a file, links it and saves a copy', async () => {
    const c = createContact(h.app.ctx, { firstName: 'Ada', email: 'ada@shop.example' });
    await h.go(`contacts/${c.id}`, /Ada/);
    await h.page.getByText('Add from Google Drive or OneDrive').click();
    await field('Words in the file or its name').fill('garden');
    await button('Find files').click();
    await button('Link Garden plan.txt').click();
    await h.see('Linked Garden plan.txt.');
    await button('Copy Garden plan.txt').click();
    await h.see('Saved a copy of Garden plan.txt.');
    await button('Garden plan.txt').waitFor();
    await h.shot('cloud-files');
    await fits();
    await h.shot('cloud-files-phone');
    await wide();
  });
});

describe('people', () => {
  it('compares the team with a group, and fills in someone new', async () => {
    await h.go('team', 'Team');
    await button('Show the groups of sam@bloom.example').click();
    await field('Group').selectOption({ label: 'Everyone' });
    await button('Fill in dee@bloom.example below').click();
    await field(/^First password/).fill('correct horse battery');
    await button('Add person').click();
    await field('dee may sign in with Google').waitFor();
    await h.shot('team-group');
    await fits();
    await h.shot('team-group-phone');
    await wide();
  });

  it('signs in to SAM with Google', async () => {
    await field('Sam may sign in with Google').check();
    await expect
      .poll(() => h.app.ctx.db.prepare('SELECT count(*) FROM own_sign_ins').pluck().get())
      .toBe(1);
    await button('Sign out').click();
    await button('Sign in with Google').waitFor();
    await h.shot('sign-in');
    await button('Sign in with Google').click();
    await agree('Google');
    await button('Sign out').waitFor();
    expect(h.errors).toEqual([]);
  });
});
