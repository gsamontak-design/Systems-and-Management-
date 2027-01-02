import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCallNote,
  createArticle,
  createContact,
  listCallNotes,
  listTasks,
  missedCalls,
  phoneSettings,
  noteRelayCan,
  saveAiCall,
  saveSettings,
  setArticlePublished,
  saveSmsAccount,
} from '@sam/core';
import { fakeListener, fakeModel } from '../../core/test/batch3Calls.helpers.js';
import { connectRelay } from './batch5Relay.kit.js';
import { startHarness, type Harness, type Page } from './harness.js';

/** Phoning: free with your own phone, missed calls, call lists, and what Twilio adds (batch 6). */
let h: Harness;
let relay: Server;
const NUMBER = '+442079460000';
const sid = (kind: string, n: number) => kind + n.toString(16).padStart(32, '0');

/** A pretend Twilio: nothing leaves this computer. */
const calls = new Map<string, Record<string, unknown>>();
let voiceUrl = 'https://old.example/voice';
const placed: string[] = [];
const twilio = (url: string, init: RequestInit = {}) => {
  const form = new URLSearchParams((init.body as string | undefined) ?? '');
  const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
  if (url.includes('/IncomingPhoneNumbers')) {
    if (init.method === 'POST') voiceUrl = form.get('VoiceUrl') ?? '';
    return json({
      incoming_phone_numbers: [
        {
          sid: sid('PN', 1),
          phone_number: NUMBER,
          friendly_name: 'Office',
          voice_url: voiceUrl,
          capabilities: { voice: true },
        },
      ],
    });
  }
  if (url.includes('/Flows/Validate')) return json({ valid: true });
  if (url.includes('/v2/Flows')) return json({ sid: sid('FW', 1) });
  if (url.endsWith('/Calls.json')) {
    const call = { sid: sid('CA', calls.size + 1), status: 'ringing', from: NUMBER };
    calls.set(call.sid, call);
    placed.push(form.get('To') ?? '');
    return json(call);
  }
  if (url.includes('ParentCallSid=')) {
    const parent = /ParentCallSid=(CA\w+)/.exec(url)?.[1];
    return json({ calls: [...calls.values()].filter((c) => c.parent === parent) });
  }
  const one = calls.get(/Calls\/(CA\w+)\.json/.exec(url)?.[1] ?? '');
  if (one !== undefined) {
    if (form.get('Status') === 'completed') one.status = 'completed';
    return json(one);
  }
  return json({ calls: [], recordings: [] });
};

beforeAll(async () => {
  const net = ((url: string | URL, init?: RequestInit) =>
    /^https:\/\/\w+\.twilio\.com\//.test(String(url))
      ? twilio(String(url), init)
      : fetch(url, init)) as typeof fetch;
  h = await startHarness({
    model: fakeModel(),
    deps: { fetch: net, listener: fakeListener('We talked about the price. Is that fine?') },
  });
  const business = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  };
  saveSettings(h.app.ctx, business);
  const connected = await connectRelay(h.app.ctx);
  relay = connected.relay;
  saveSettings(h.app.ctx, { ...business, publicBaseUrl: connected.base });
}, 120_000);
afterAll(async () => {
  await h.close();
  relay.close();
});

/** The link for the phone app must not really open one here. */
const noPhoneApp = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { dialled: string[] };
    w.dialled = [];
    document.addEventListener('click', (e) => {
      const a = (e.target as Element).closest('a[href^="tel:"]');
      if (a === null) return;
      e.preventDefault();
      w.dialled.push(a.getAttribute('href') ?? '');
    });
  });
const dialled = (page: Page) =>
  page.evaluate(() => (window as unknown as { dialled: string[] }).dialled);
const wide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);
const narrow = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  expect(await wide(h.page)).toBeLessThanOrEqual(390);
  await h.shot(`${name}-phone`);
  await h.page.setViewportSize({ width: 1400, height: 900 });
};
const button = (name: string | RegExp) => h.page.getByRole('button', { name });

describe('calls', () => {
  it('the free ways: set up, an example email, calling and the result', async () => {
    const { ctx } = h.app;
    await h.go('calls/setup', 'Calls');
    await h.see('Free: call with your own iPhone');
    await h.see('Paid extra: your own Twilio number');
    await h.page.getByLabel('Numbers without a country code are from').selectOption('GB');
    await h.page.getByLabel('Words to count in calls').fill('price, delivery');
    await button('Save').first().click();
    await h.see('Saved.');
    expect(phoneSettings(ctx)).toMatchObject({ country: 'GB', topics: ['price', 'delivery'] });
    await h.page.getByLabel('Address the emails come from').fill('calls@phones.example');
    await h.page
      .getByLabel('Paste one of these emails')
      .fill('Missed call\nYour line: 020 7946 0000\nCaller: 07700 900456');
    await button('Find the number').click();
    await h.page.getByRole('radio', { name: '07700 900456' }).click();
    await h.shot('calls-setup');
    await button('Use these emails').click();
    await h.see('calls@phones.example');
    expect(phoneSettings(ctx).senders).toEqual([
      { address: 'calls@phones.example', before: '# # caller:' },
    ]);
    await narrow('calls-setup');

    await h.go('calls', 'Calls');
    await h.see('Nobody is waiting.');
    await button('Add a missed call').click();
    await h.page.getByLabel('Number that called').fill('07700 900456');
    await h.page.getByLabel('Name (optional)').fill('Priya');
    await button('Add to the list').click();
    await h.page.getByRole('link', { name: 'Priya' }).waitFor();
    await h.shot('calls-missed');
    await narrow('calls-missed');
    await button('Call Priya back').click();
    await noPhoneApp(h.page);
    await h.page.getByRole('link', { name: 'Call with my iPhone' }).click();
    expect(await dialled(h.page)).toEqual(['tel:+447700900456']);
    await h.see('SAM can’t see calls made with your own phone');
    await h.page.getByLabel('How it went').selectOption('connected');
    await h.page.getByLabel('Next task').fill('Send Priya the quote');
    await h.page.getByLabel('Note of the call').fill('Wants twenty boxes');
    await h.shot('calls-result');
    await button('Save the call').click();
    await h.see('Nobody is waiting.');
    expect(missedCalls(ctx)).toEqual([]);
    expect(listTasks(ctx, { status: 'open' }).items.map((t) => t.title)).toContain(
      'Send Priya the quote',
    );
  }, 60_000);

  it('a contact’s page: call, what they said about calls, and the timeline', async () => {
    const { ctx } = h.app;
    const ann = createContact(ctx, { firstName: 'Ann', phone: '07700 900001' });
    await h.go(`contacts/${ann.id}`, 'Ann');
    await h.page.getByRole('link', { name: 'Call with my iPhone' }).waitFor();
    await h.page.getByText('What they said about calls').click();
    await h.page.getByLabel('They asked not to be called').click();
    await h.see('asked not to be called.');
    expect(await h.page.getByRole('link', { name: 'Call with my iPhone' }).count()).toBe(0);
    await h.shot('calls-contact');
  }, 30_000);

  it('a call list, one click for each call', async () => {
    const { ctx } = h.app;
    createContact(ctx, { firstName: 'Bo', phone: '07700 900002', country: 'United Kingdom' });
    await h.go('lists', 'Lists');
    const made = await h.page.evaluate(async () => {
      const r = await fetch('/api/createSegment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
        body: JSON.stringify({
          segment: {
            name: 'Everyone',
            filter: { field: 'firstName', op: 'is_not_empty' },
          },
        }),
      });
      return r.status;
    });
    expect(made).toBe(200);
    // Whatever the day and time are here: called at any hour, for this test.
    saveSettings(ctx, {
      businessHours: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
    });
    await h.page.evaluate(async () => {
      await fetch('/api/savePhone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
        body: JSON.stringify({ settings: { hours: { from: '00:00', until: '23:59' } } }),
      });
    });
    await h.go('calls/lists', 'Calls');
    await h.page.getByLabel('Name of the call list').fill('December');
    await h.page.getByLabel('Who is on it').selectOption('Everyone');
    await button('Start this list').click();
    await h.see('Next: Bo');
    await h.see('Called in the last few days');
    await h.see(/— .*asked not to be called/);
    await h.shot('calls-list');
    await narrow('calls-list');
    await noPhoneApp(h.page);
    await h.page.getByRole('link', { name: 'Call with my iPhone' }).click();
    await h.page.getByLabel('How it went').selectOption('no answer');
    await button('Save the call').click();
    await h.see('Nobody left to call now');
    await h.see('1 of 3 done');
  }, 40_000);

  it('numbers from what was said', async () => {
    const { ctx } = h.app;
    const note = addCallNote(ctx, undefined, {
      kind: 'call',
      transcript: 'What is the price? The price is ten.',
    });
    await h.go(`call-notes/${note.id}`, 'Call');
    await h.see('In numbers');
    await h.see('2 times');
    await h.shot('calls-note');
    await h.go('calls/numbers', 'Calls');
    await h.see('SAM does not judge');
    await h.shot('calls-numbers');
  }, 30_000);

  it('through Twilio: number, a call from the business number, voicemail and the menu', async () => {
    const { ctx } = h.app;
    saveSmsAccount(ctx, {
      provider: 'twilio',
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: 'b'.repeat(32),
      from: NUMBER,
    });
    await h.go('calls', 'Calls');
    await h.go('calls/setup', 'Calls');
    await button('Choose the number').click();
    await button('Use this number').click();
    await h.see(`Your number: ${NUMBER}`);
    await h.page.getByLabel('Number of your own phone').fill('07700 900111');
    await button('Save my number').click();
    await button('Type a message').click();
    await h.page.getByLabel('Name of the message').fill('Please call');
    await h.page.getByLabel('Words the computer’s voice says').fill('Hello, please call us back.');
    await button('Save message').click();
    await h.see('computer’s voice');
    await h.shot('calls-setup-twilio');
    await narrow('calls-setup-twilio');

    const cy = createContact(ctx, { firstName: 'Cy', phone: '07700 900003' });
    await h.go(`contacts/${cy.id}`, 'Cy');
    await button('Call from the business number').click();
    await h.see('Your own phone is ringing.');
    expect(placed).toEqual(['+447700900111']);
    const [mine] = [...calls.values()];
    if (mine === undefined) throw new Error('no call');
    mine.status = 'in-progress';
    const theirs: Record<string, unknown> = {
      sid: sid('CA', 99),
      parent: mine.sid,
      status: 'in-progress',
    };
    calls.set(sid('CA', 99), theirs);
    await h.see('You are connected.');
    await h.see('Did a voicemail answer?');
    await h.shot('calls-going');
    const price = { price: '-0.0140', price_unit: 'USD' };
    Object.assign(theirs, { status: 'completed', duration: '65', ...price });
    Object.assign(mine, { status: 'completed', ...price });
    await h.see('How did the call go?');
    await h.page.getByLabel('How it went').selectOption('connected');
    await h.page.getByLabel('Note of the call').fill('Fine');
    await button('Save the call').click();
    await h.see('1 min 5 s');
    await h.shot('calls-timeline');

    await h.go('calls/menu', 'Calls');
    await h.see('This is a menu with fixed steps');
    await h.page.getByLabel('Outside the business hours in Settings').click();
    await button('Add a choice').click();
    await h.page.getByLabel('Press 1 for').fill('Sales');
    await h.page.getByLabel('Phones for 1 (').fill('07700 900001');
    await button('Save the menu').click();
    await h.see('Callers do not hear it yet.');
    await button('Show me what will change').click();
    await h.see('https://old.example/voice');
    await h.see('Press 1 for Sales');
    await h.shot('calls-menu');
    await narrow('calls-menu');
    expect(voiceUrl).toBe('https://old.example/voice');
    await button('Yes, put it in use').click();
    await h.see('In use since');
    expect(voiceUrl).toContain(sid('FW', 1));
    await button('Put the old setting back').click();
    await h.see('not in use');
    expect(voiceUrl).toBe('https://old.example/voice');

    noteRelayCan(h.app.ctx, { can: ['calls'] });
    // The AI can talk with callers too: what it still needs is said, then what will happen.
    await h.page.getByLabel('When the AI takes a call').selectOption('nobody');
    await h.page.getByLabel('Most it may cost in a day').fill('3');
    await button('Save the menu').click();
    await h.see('Publish one first');
    const article = createArticle(ctx, { title: 'Opening hours', body: 'We open at 9:00.' });
    setArticlePublished(ctx, article.id, true);
    await button('Save the menu').click();
    await h.see('Callers do not hear it yet.');
    await button('Show me what will change').click();
    await h.see('not with a person');
    await h.see('After about $3 in a day');
    saveAiCall(ctx, {
      ...{ sid: sid('CA', 500), contactId: null, number: '+447700900999', noteId: null },
      ...{ startedAt: new Date().toISOString(), endedAt: null, turns: [], answers: 2 },
      ...{ offered: [], wish: null, outcome: 'answered' },
    });
    await h.go('calls', 'Calls');
    await h.go('calls/menu', 'Calls');
    await h.see('Got an answer');
    await h.see('About $0.10 today');
    await h.shot('calls-ai');
    await narrow('calls-ai');
  }, 90_000);

  it('on the phone: call, say how it went, and send a recording', async () => {
    const { ctx } = h.app;
    const zoe = createContact(ctx, { firstName: 'Zoe', phone: '07700 900004' });
    await h.go('outside', 'Phones and other computers');
    await button('Open the way in for phones').click();
    await button('Connect my phone').click();
    const code = (await h.page.locator('.code-big').textContent()) ?? '';
    const phone = await h.phone();
    await phone.goto(await h.page.getByLabel('Address for your phone').inputValue());
    await phone.getByLabel('Code from SAM').fill(code);
    await phone.getByRole('button', { name: 'Connect' }).click();
    await phone.getByLabel('PIN (6 to 12 numbers)').fill('480913');
    await phone.getByLabel('The same PIN again').fill('480913');
    await phone.getByRole('button', { name: 'Save' }).click();
    await phone.getByRole('button', { name: 'Contacts' }).click();
    await phone.getByRole('link', { name: 'Zoe' }).click();
    await phone.getByRole('link', { name: 'Call +447700900004' }).waitFor();
    await h.shotOf(phone, 'calls-phone-contact');
    await noPhoneApp(phone);
    await phone.getByRole('link', { name: 'Call +447700900004' }).click();
    expect(await dialled(phone)).toEqual(['tel:+447700900004']);
    // Coming back from the phone app.
    await phone.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await phone.getByText('How did the call go?').waitFor();
    await phone.getByLabel('What happened').selectOption('no answer');
    await h.shotOf(phone, 'calls-phone-result');
    expect(await wide(phone)).toBeLessThanOrEqual(390);
    await phone.getByRole('button', { name: 'Save', exact: true }).click();
    await phone.getByText('Saved.').waitFor();
    await phone.getByRole('button', { name: 'Add a recording' }).click();
    await phone.getByLabel('Recording (up to 30 MB)').setInputFiles({
      name: 'Garden.m4a',
      mimeType: 'audio/mp4',
      buffer: Buffer.alloc(150_000, 7),
    });
    await phone.getByLabel('What was it about?').fill('The garden');
    await h.shotOf(phone, 'calls-phone-recording');
    await phone.getByRole('button', { name: 'Send to SAM' }).click();
    await phone.getByText('The recording is at your computer').waitFor();
    expect(listCallNotes(ctx, { contactId: zoe.id })[0]).toMatchObject({
      title: 'The garden',
      kind: 'meeting',
    });
    expect(await phone.getByText('null').count()).toBe(0);
  }, 60_000);

  it('nothing went wrong in the browser', () => {
    expect(h.errors).toEqual([]);
  });
});
