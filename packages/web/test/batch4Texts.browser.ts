import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addToList,
  checkNumbers,
  createCampaign,
  createContact,
  createHandPickedList,
  createInvoice,
  createLandingPage,
  createRecord,
  createTrackingLink,
  defineObject,
  getAgeCheck,
  issueInvoice,
  listMail,
  receiveSms,
  recordPayment,
  saveSettings,
  saveSmsAccount,
  sendDueTexts,
  subscribe,
  takeTextsIn,
  recordEvent,
  type ChatModel,
  type OutgoingSms,
  type SmsTransport,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const sent: OutgoingSms[] = [];
const sms: SmsTransport = {
  send: (m) => {
    sent.push(m);
    return Promise.resolve({ providerMessageId: `SM${String(sent.length)}` });
  },
  delivery: () => Promise.resolve({ result: 'delivered', reason: null }),
  media: () => Promise.resolve(PNG),
  templates: () =>
    Promise.resolve(
      ['approved', 'pending'].map((status, i) => ({
        id: `HX${String(i).repeat(32)}`,
        name: `spring_offer_${status}`,
        language: 'en',
        body: 'Hi {{1}}, the spring roses are in. Reply STOP to stop.',
        variables: { '1': 'Ann' },
        status,
        category: 'MARKETING',
      })),
    ),
};

/** What the AI answers next. */
let answer: unknown = {};
const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: JSON.stringify(answer), toolCalls: [] }),
};

let h: Harness;
let people: { id: string; phone: string | null }[] = [];
beforeAll(async () => {
  h = await startHarness({ deps: { makeSms: () => sms }, model });
  const { ctx } = h.app;
  // Wherever and whenever this runs, it is about noon for the customers.
  const off = 12 - new Date().getUTCHours();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: off === 0 ? 'Etc/GMT' : `Etc/GMT${off > 0 ? '-' : '+'}${String(Math.abs(off))}`,
    defaultCurrency: 'GBP',
  });
  saveSmsAccount(ctx, {
    provider: 'twilio',
    accountSid: `AC${'b'.repeat(32)}`,
    authToken: 'f'.repeat(32),
    from: '+447700900000',
    whatsappFrom: '+447700900001',
  });
  people = ['Ann', 'Bob', 'Cat'].map((firstName, i) =>
    createContact(ctx, { firstName, lastName: 'Lee', phone: `+4477009001${String(i)}0` }),
  );
  const list = createHandPickedList(ctx, { name: 'Regulars' });
  addToList(ctx, { id: list.id, contactIds: people.map((p) => p.id) });
  for (const p of people.slice(0, 2)) {
    subscribe(ctx, p.id, { channel: 'sms', basis: 'consent', source: 'till' });
  }
  takeTextsIn(ctx);
}, 120_000);
afterAll(() => h.close());

const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const person = (i: number) => people[i] ?? { id: '', phone: '' };

it('sends a text to a list after a check of length and cost, and shows the results', async () => {
  const { page, go, see, shot, app } = h;
  await go('emails', /.*/);
  await page.getByRole('link', { name: 'Texts', exact: true }).click();
  await see('No texts to a list yet');
  await page.getByLabel('One part of a text').fill('0.04');
  await button('Save prices').click();
  await button('New text').click();
  await page.getByLabel('Name (only you see it)').fill('Spring roses');
  await page.getByLabel('Who gets it').selectOption({ label: 'Regulars' });
  await page.getByLabel('Your text').fill('Hi {{firstName}}, the roses are in 🌹');
  await shot('texts-new');
  await button('Save and check').click();
  await see('2 people');
  await see('£0.08');
  await see(/agreed to marketing by text/);
  await see('What Ann Lee will read');
  await see(/Hi Ann, the roses are in/);
  await shot('texts-check');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('texts-check-phone');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(wide).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Send to 2 people').click();
  await see('Results');
  await sendDueTexts(app.ctx, sms);
  await see('Sent');
  await expect.poll(() => sent.length).toBe(2);
  await go('texts', 'Texts');
  await page.getByRole('link', { name: 'Spring roses' }).click();
  await see('Asked to stop within a week');
  await shot('texts-results');
});

it('uses only approved WhatsApp templates, for people who agreed to WhatsApp', async () => {
  const { page, go, see, shot } = h;
  await go(`contacts/${person(0).id}`, /Ann/);
  await button('Mark WhatsApp subscribed').click();
  await button('Unsubscribe WhatsApp').waitFor();
  await go('texts', 'Texts');
  await button('New text').click();
  await page.getByLabel('Name (only you see it)').fill('On WhatsApp');
  await page.getByLabel('Who gets it').selectOption({ label: 'Regulars' });
  await page.getByLabel('Send as').selectOption('whatsapp');
  await see('1 other is not approved');
  await page.getByLabel('Approved template').selectOption({ label: 'spring offer approved (en)' });
  await page.getByLabel('What goes in gap 1').fill('{{firstName}}');
  await shot('texts-whatsapp');
  await button('Save and check').click();
  await see('1 person');
  await see(/agreed to WhatsApp marketing/);
  await see('Hi Ann, the spring roses are in. Reply STOP to stop.');
});

it('answers texts in the team inbox, with pictures and unknown numbers', async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  const text = (from: string | null, body: string, key: string, more: object = {}) =>
    receiveSms(ctx, { from: from ?? '', text: body, key, at: ctx.now(), ...more });
  text(person(0).phone, 'Is this one still there?', 'i1', { media: ['https://api.twilio.com/a'] });
  text(person(1).phone, 'Hello on WhatsApp', 'i2', { via: 'whatsapp' });
  text('+15550001111', 'Do you deliver?', 'i3');
  takeTextsIn(ctx);
  await go('inbox', 'Team inbox');
  await see('Texts from numbers you don’t know');
  await shot('texts-inbox');
  await page.getByLabel('First name').fill('Dee');
  await page
    .locator('li')
    .filter({ hasText: '+15550001111' })
    .getByRole('button', { name: 'Save it' })
    .click();
  await see('Do you deliver?');
  await page.getByLabel('Written by').selectOption('whatsapp');
  await see('Hello on WhatsApp');
  await page.getByLabel('Written by').selectOption('sms');
  const id = listMail(ctx, { contactId: person(0).id }).items[0]?.id ?? '';
  await go(`inbox/${id}`, 'Text messages');
  await expect
    .poll(
      async () => {
        await go('inbox', 'Team inbox');
        await go(`inbox/${id}`, 'Text messages');
        await page.waitForTimeout(500);
        return page.locator('img.text-picture').count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
  await page.getByLabel('Your answer').fill('Yes! Shall I keep it?');
  await shot('texts-conversation');
  await button('Send and mark as done').click();
  await see('Yes! Shall I keep it?');
  await expect.poll(() => sent.at(-1)?.text).toBe('Yes! Shall I keep it?');
  await button('Open again').waitFor();
  // A picture needs the website relay, and it says so plainly.
  await page.getByLabel('Your answer').fill('Look');
  await page
    .getByLabel(/^Picture \(optional/)
    .setInputFiles({ name: 'rose.png', mimeType: 'image/png', buffer: PNG });
  await see('secret link on your website for one day');
  await button('Send answer').click();
  await see(/connect your website relay first/);
}, 90_000);

it('notes an age check on a contact', async () => {
  const { page, go, see, shot, app } = h;
  await go(`contacts/${person(2).id}`, /Cat/);
  await button('Note an age check').click();
  await page.getByLabel('What they said or showed').fill('Showed a driving licence');
  await button('They are old enough').click();
  await see('18 or over');
  await see(/Showed a driving licence/);
  await shot('texts-age');
  expect(getAgeCheck(app.ctx, person(2).id)).toMatchObject({ status: 'confirmed' });
  await button('Forget it').click();
  await see('Nobody asked yet');
});

it('gives and uses loyalty points', async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  await go('rewards', 'Rewards');
  await button('Set up points').click();
  await page.getByLabel('Points for every £1.00 paid').fill('2');
  await page.getByLabel('What one point is worth (GBP)').fill('0.05');
  await shot('rewards-rules');
  await button('Turn on').click();
  await see('Customers get 2 points');
  const invoice = (cents: number) => {
    const inv = createInvoice(ctx, {
      contactId: person(0).id,
      lines: [{ name: 'Roses', quantity: 1, unitPrice: cents }],
    });
    return issueInvoice(ctx, inv.id);
  };
  recordPayment(ctx, invoice(50).id, { amount: 50, method: 'cash' });
  const next = invoice(20);
  await go(`money/${next.id}`, /INV-/);
  await page.getByLabel('Points to use').fill('100');
  await button('Take £5.00 off').click();
  await see('Points used.');
  await see(/£15\.00/);
  await go(`contacts/${person(0).id}`, /Ann/);
  await see(/Loyalty points/);
  await page.getByText('Every change').click();
  await see(/Used/);
  await page.getByText('Give or take points').click();
  await page.getByLabel('Points (minus takes away)').fill('10');
  await page.getByLabel('Why').fill('Birthday');
  await button('Change points').click();
  await see(/Birthday/);
  await shot('rewards-contact');
});

it('rewards people who bring customers', async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  createLandingPage(ctx, { slug: 'offer', title: 'Offer', blocks: [{ type: 'text', text: 'Hi' }] });
  await go('rewards', 'Rewards');
  await see('Points customers have');
  await button('Add someone').click();
  await page.getByLabel('Who', { exact: true }).selectOption({ label: 'Bob Lee' });
  await page.getByLabel('Percentage (without tax)').fill('10');
  await button('Add').click();
  await page.getByRole('link', { name: 'Bob Lee' }).click();
  await see('What you owe them');
  await page.getByLabel('Page address').fill('https://bloom.example/offer');
  expect(await page.getByLabel('Link to give them').inputValue()).toBe(
    'https://bloom.example/offer?utm_source=bob-lee&utm_medium=referral&utm_content=bob-lee',
  );
  await page.getByLabel('Add someone by hand', { exact: true }).selectOption({ label: 'Cat Lee' });
  await button('Add').click();
  await see('Added by hand');
  const inv = createInvoice(ctx, {
    contactId: person(2).id,
    lines: [{ name: 'Tulips', quantity: 1, unitPrice: 80 }],
  });
  issueInvoice(ctx, inv.id);
  recordPayment(ctx, inv.id, { amount: 80, method: 'cash' });
  await go('rewards', 'Rewards');
  await see('£8.00');
  await shot('rewards');
  await page.getByRole('link', { name: 'Bob Lee' }).click();
  await page.getByLabel('Note (optional)').fill('Bank transfer');
  await button('Note that you paid').click();
  await see('You paid them');
  await shot('rewards-partner');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('rewards-partner-phone');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1400, height: 900 });
});

it('builds a report on own records, in words too, and says when a number is odd', async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  defineObject(ctx, {
    key: 'vehicle',
    label: 'Vehicle',
    plural: 'Vehicles',
    fields: [
      { key: 'make', label: 'Make', type: 'select', options: ['Ford', 'Kia'] },
      { key: 'weight', label: 'Weight in kg', type: 'number' },
    ],
  });
  for (const [name, make, weight] of [
    ['Van', 'Ford', 1200],
    ['Lorry', 'Ford', 3000],
    ['Car', 'Kia', 900],
  ] as const) {
    createRecord(ctx, 'vehicle', { name, values: { make, weight } });
  }
  // Ten forms on this weekday in each of eight weeks, and none yesterday.
  const day = 86_400_000;
  const yesterday = Date.now() - day; // About noon, see above.
  for (let week = 1; week <= 8; week++) {
    for (let i = 0; i < 10; i++) {
      recordEvent(ctx, {
        type: 'form.submitted',
        anonymousId: 'visitor',
        occurredAt: new Date(yesterday - week * 7 * day).toISOString(),
      });
    }
  }
  // The app may have looked already, before these were here.
  ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'number_alerts'").run();
  checkNumbers(ctx);

  await go('reports', 'Reports');
  await see('Unusual numbers');
  await see(/usually has about 10/);
  await page.getByLabel('Tell me when a number is unusual').uncheck();
  await page
    .getByRole('combobox', { name: 'Count', exact: true })
    .selectOption({ label: 'Vehicles' });
  await page.getByLabel('Measure').selectOption({ label: 'Total Weight in kg' });
  await page.getByLabel('Grouped by').first().selectOption({ label: 'Make' });
  await button('Run report').click();
  await see('Total Weight in kg of Vehicles by Make');
  await see('4,200');
  await page.getByLabel('Only some of them').selectOption({ label: 'Choose by Make' });
  await page.getByRole('combobox', { name: 'Where Make is' }).selectOption('Kia');
  await see('Only where Make is Kia');
  await button('Run report').click();
  await see('Total: 900');
  await shot('reports-own');

  answer = {
    about: 'custom:vehicle',
    measure: 'average',
    field: 'custom.weight',
    groupBy: '',
    period: 'all_time',
    compare: false,
    only: [{ field: 'custom.make', value: 'ford' }],
    missing: 'who drives them',
  };
  await page
    .getByLabel('Ask in your own words')
    .fill('Average weight of our Fords, and who drives');
  await button('Make this report').click();
  await see('Average Weight in kg of Vehicles');
  await see('2,100');
  await see('who drives them');
  expect(await page.getByLabel('Measure').inputValue()).toBe('average:custom.weight');
  await shot('reports-words');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('reports-words-phone');
  // The builder fits a phone (the tables further down the page are older, and wider).
  const box = await page.getByRole('button', { name: 'Run report' }).boundingBox();
  const asked = await page.getByLabel('Ask in your own words').boundingBox();
  for (const b of [box, asked]) expect((b?.x ?? 999) + (b?.width ?? 0)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1400, height: 900 });
});

it('plans a campaign with AI as drafts, and explains the results of one', async () => {
  const { page, go, see, shot, app } = h;
  const { ctx } = app;
  answer = {
    name: 'Spring gardens',
    emails: [
      {
        subject: 'Spring is near',
        body: 'Hi {{firstName|there}},\n\nTime for the garden.',
        day: 0,
      },
      { subject: 'Last places', body: 'Hi {{firstName|there}},\n\nA few places left.', day: 7 },
    ],
    page: {
      title: 'Spring gardens',
      description: 'Ready for spring',
      text: 'We dig.',
      points: ['Tidy'],
    },
    posts: [{ channel: 'facebook', text: 'Spring is near!', day: 2 }],
  };
  await go('campaigns', 'Campaigns');
  await button('Plan with AI').click();
  await page.getByLabel('Your goal').fill('Ten new customers for spring garden work');
  await button('Write a plan').click();
  await page.getByLabel('Subject of email 1').fill('Spring is here');
  await page.getByLabel('Keep email 2').uncheck();
  await page.getByLabel('First day').fill('2030-03-01');
  await shot('campaign-plan');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('campaign-plan-phone');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Keep as drafts').click();
  await page.getByRole('heading', { name: 'Spring gardens', exact: true }).waitFor();
  await see('No link or automation belongs to this campaign yet, so there is nothing to measure.');
  await go('emails', /.*/);
  await see('Spring gardens: email 1');

  const c = createCampaign(ctx, { name: 'Autumn', costCents: 5000 });
  createTrackingLink(ctx, {
    name: 'Autumn',
    url: 'https://bloom.example/autumn',
    source: 'facebook',
    medium: 'social',
    campaign: c.tag,
  });
  answer = {
    sentences: [
      { text: 'It cost £50.00 so far.', facts: ['F3'] },
      { text: 'It reached 900 people.', facts: ['F1'] },
    ],
  };
  await go(`campaigns/${c.id}`, 'Autumn');
  await see('The campaign reached 0 people.');
  await button('Explain it in words').click();
  await see('It cost £50.00 so far.');
  expect(await page.getByText('900 people').count()).toBe(0);
  await shot('campaign-meaning');
});

it('shows no errors anywhere', () => {
  expect(h.errors).toEqual([]);
});
