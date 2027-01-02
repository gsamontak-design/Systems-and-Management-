import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCampaign,
  createContact,
  listContacts,
  listLeadForms,
  saveRelayConnection,
  subscribe,
  type ChatModel,
} from '@sam/core';
import {
  BOT,
  BOT_KEY,
  BSKY,
  fakeNet,
  MASTODON,
  PAGE,
  type Asked,
} from '../../core/test/batch6Social.fakes.js';
import { startHarness, type Harness } from './harness.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const none = { body: { data: [] } };
const net = fakeNet({
  ...BSKY,
  ...MASTODON,
  ...PAGE,
  ...BOT,
  uploadBlob: { body: { blob: {} } },
  createRecord: { body: { uri: 'at://did:plc:bloom/app.bsky.feed.post/abc' } },
  getPosts: { body: { posts: [{ likeCount: 12, replyCount: 3, repostCount: 2 }] } },
  getUpdates: { body: { result: [] } },
  sendMessage: { body: { result: { message_id: 2 } } },
  'platform=messenger': none,
  'platform=instagram': none,
  '100/posts': none,
  '200/media': none,
  '100/messages': { body: { message_id: 'm_9' } },
  leadgen_forms: { body: { data: [{ id: '700', name: 'Autumn offer' }] } },
  '700/leads': none,
});
const model: ChatModel = {
  name: 'fake',
  chat: () =>
    Promise.resolve({ content: 'Thank you, Kim. We are glad the tulips lasted.', toolCalls: [] }),
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ model, deps: { fetch: net.fetch } });
}, 120_000);
afterAll(async () => {
  await h.close();
});

const field = (name: string | RegExp) => h.page.getByLabel(name);
const button = (name: string | RegExp) => h.page.getByRole('button', { name, exact: true });
const link = (name: string | RegExp) => h.page.getByRole('link', { name });
/** A busy computer may take a while. */
const soon = { timeout: 15_000 };
const phoneWidth = async (shot: string) => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  await h.shot(shot);
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.page.setViewportSize({ width: 1400, height: 900 });
};
const box = (d: Date) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const work = () => h.app.background.runJob('social');
const body = (a: Asked | undefined) => a?.body as Record<string, unknown>;

describe('social networks and advertising', () => {
  it('connects accounts with the business’s own keys', async () => {
    const { page, see } = h;
    await h.go('social', 'Social and advertising');
    await see(/Signal is not here/);
    net.rules.createSession = { status: 401, body: { error: 'AuthenticationRequired' } };
    await button('Connect Bluesky').click();
    await field('Your name on Bluesky').fill('bloom.bsky.social');
    await field('App password').fill('abcd-efgh-ijkl-mnop');
    await button('Connect').click();
    await page.locator('form .error').first().waitFor();
    Object.assign(net.rules, BSKY);
    await button('Connect').click();
    await see('bloom.bsky.social');
    await button('Connect Mastodon').click();
    await field('Your server').fill('mastodon.example');
    await field('Access token').fill('masto-key');
    await h.shot('social-connect');
    await button('Cancel').click();
    await button('Connect Telegram').click();
    await field('Token').fill(BOT_KEY);
    await button('Connect').click();
    await see(/bloom_bot/);
    await button('Connect Facebook Page and Instagram').click();
    await field('Access token').fill('page-key');
    await button('Connect').click();
    await see('Bloom Flowers');
    await field(/Bring new Facebook messages/).check();
    await expect
      .poll(async () => {
        await h.go('home', /./);
        await h.go('social', 'Social and advertising');
        await see('Bloom Flowers');
        return page.locator('input[type=checkbox]:checked').count();
      }, soon)
      .toBe(1);
    await h.shot('social');
    await phoneWidth('social-phone');
  });

  it('plans a post with a picture, and SAM puts it up once an admin said yes', async () => {
    const { page, see } = h;
    createCampaign(h.app.ctx, { name: 'Spring tulips' });
    await h.go('approvals', 'Approvals');
    await field(/need an admin's yes first/).click();
    await see('Nothing is waiting.');
    await h.go('calendar', /./);
    await field('Where').selectOption('bluesky');
    await field('When').fill(box(new Date(Date.now() - 120_000)));
    await field(/^Post/).fill('Tulips are in!');
    await field('Picture (optional)').setInputFiles({
      ...{ name: 'tulips.png', mimeType: 'image/png', buffer: PNG },
    });
    await field(/What the picture shows/).fill('A bunch of red tulips');
    await field('Campaign (optional)').selectOption({ label: 'Spring tulips' });
    await h.shot('social-plan');
    await button('Plan post').click();
    await link(/Tulips are in!/).click();
    await page.locator('h1').filter({ hasText: 'Bluesky post' }).waitFor();
    await field(/SAM puts this on Bluesky/).check();
    await see(/An admin has to say yes before this post is put up/);
    await work();
    expect(net.to('createRecord')).toHaveLength(0);
    await h.shot('social-post');
    await phoneWidth('social-post-phone');
    await button('Say yes').click();
    await see('approved');
    await work();
    await work();
    expect(net.to('createRecord')).toHaveLength(1);
    await h.go('campaigns', 'Campaigns');
    await link('Spring tulips').click();
    await see('Reached');
    await see('12');
    await h.shot('social-campaign');
    await link(/Bluesky: Tulips are in!/).click();
    await see('What became of it');
    await see(/Likes: 12\. Comments: 3\. Shares: 2\. People reached: not given\./);
    expect(await link('See it on Bluesky').getAttribute('href')).toContain('https://bsky.app/');
  });

  it('asks a person to look when nobody knows whether a post went out', async () => {
    const { page, see } = h;
    net.rules.createRecord = 'offline';
    await h.go('calendar', /./);
    await field('Where').selectOption('bluesky');
    await field('When').fill(box(new Date(Date.now() - 120_000)));
    await field(/^Post/).fill('Roses tomorrow');
    await button('Plan post').click();
    await link(/Roses tomorrow/).click();
    await field(/SAM puts this on Bluesky/).check();
    await button('Say yes').click();
    await see('approved');
    await work();
    await work();
    expect(net.to('createRecord')).toHaveLength(2);
    await h.go('calendar', /./);
    await see('please check');
    await h.shot('social-calendar');
    await link(/Roses tomorrow/).click();
    await button('It is there').click();
    await see('What became of it');
    expect(await page.getByRole('alert').count()).toBe(0);
  });

  it('gets a LinkedIn post ready for a person to put up', async () => {
    const { page, see } = h;
    await h.go('calendar', /./);
    await field('Where').selectOption('linkedin');
    await field('When').fill(box(new Date(Date.now() - 120_000)));
    await field(/^Post/).fill('We are hiring');
    await button('Plan post').click();
    await link(/We are hiring/).click();
    await page.locator('h1').filter({ hasText: 'LinkedIn post' }).waitFor();
    await button('Change').click();
    await field(/^Post/).fill('We are hiring a florist');
    await field('Link (optional)').fill('https://bloom.example/jobs');
    await button('Save post').click();
    await see('We are hiring a florist');
    expect(await link('Open LinkedIn').getAttribute('href')).toContain('linkedin.com');
    await button('I posted it').click();
    await see('What became of it');
  });

  it('answers Facebook and Telegram in the team inbox, inside the network’s time', async () => {
    const { page, see } = h;
    const now = Date.now();
    const talk = (id: string, text: string, at: number) => ({
      body: {
        data: [
          {
            id: 't_1',
            messages: {
              data: [
                {
                  ...{ id, message: text, from: { id: '555', name: 'Kim Lee' } },
                  created_time: new Date(at).toISOString(),
                  to: { data: [{ id: '100', name: 'Bloom' }] },
                },
              ],
            },
          },
        ],
      },
    });
    net.rules['platform=messenger'] = talk('m_1', 'Are you open on Sunday?', now);
    net.rules.getUpdates = {
      body: {
        result: [
          {
            update_id: 1,
            message: {
              ...{ message_id: 1, date: Math.floor(now / 1000), text: 'Do you deliver?' },
              ...{ from: { id: 42, first_name: 'Ana' }, chat: { id: 42, type: 'private' } },
            },
          },
        ],
      },
    };
    await work();
    await h.go('inbox', 'Team inbox');
    await see('Do you deliver?');
    await field('Written by').selectOption('facebook');
    await page.getByText('Do you deliver?').first().waitFor({ state: 'detached' });
    await h.shot('social-inbox');
    await link(/Kim Lee/)
      .first()
      .click();
    await see(/You can answer until/);
    await field('Your answer').fill('Yes, till five.');
    await h.shot('social-answer');
    await phoneWidth('social-answer-phone');
    await button('Send answer').click();
    await see('Yes, till five.');
    expect(body(net.to('100/messages').at(-1))).toMatchObject({ recipient: { id: '555' } });
    // A day later the network's own time for answering is over: nothing is sent.
    h.app.ctx.db
      .prepare("UPDATE mail_messages SET created_at = '2026-01-02T00:00:00.000Z' WHERE kind = 'in'")
      .run();
    await h.go('inbox', 'Team inbox');
    await link(/Kim Lee/)
      .first()
      .click();
    await see(/that has passed/);
    expect(await button('Send answer').count()).toBe(0);
    await h.shot('social-answer-closed');
    await h.go('inbox', 'Team inbox');
    await link(/Ana/).first().click();
    await field('Your answer').fill('We do!');
    await button('Send answer').click();
    await see('We do!');
    expect(net.to('sendMessage')).toHaveLength(1);
  });

  it('takes answers from advertisement forms, with the consent they gave', async () => {
    const { page, see } = h;
    await h.go('social', 'Social and advertising');
    await see(/connect your website relay/);
    await button('Show the forms of my Page').click();
    await button('Add Autumn offer').click();
    await see('added');
    saveRelayConnection(h.app.ctx, {
      ...{ url: 'https://relay.example', siteId: 'site_abcdefghijklmnop', pullKey: 'k'.repeat(32) },
    });
    await h.go('home', /./);
    await h.go('social', 'Social and advertising');
    await field('Name of the Google form').fill('Spring offer');
    await button('Add Google form').click();
    await see(/SAM does not show it again/);
    const key = await field('Key for Spring offer').inputValue();
    const address = await field('Address for Spring offer').inputValue();
    await h.shot('social-forms');
    const send = (lead_id: string, more: object) =>
      fetch(`${h.app.url}/hooks/${address.split('/').at(-1) ?? ''}`, {
        method: 'POST',
        body: JSON.stringify({
          ...{ lead_id, google_key: key },
          user_column_data: [
            { column_id: 'EMAIL', string_value: `${lead_id}@example.com` },
            { column_id: 'May we email you offers?', string_value: 'Yes' },
          ],
          ...more,
        }),
      });
    expect((await send('test', { is_test: true })).status).toBe(202);
    await h.go('home', /./);
    await h.go('social', 'Social and advertising');
    await see(/test came in/);
    const google = page.locator('li').filter({ hasText: 'Spring offer' });
    await google.getByRole('button', { name: 'Campaign and consent' }).click();
    await field('Campaign (optional)').selectOption({ label: 'Spring tulips' });
    await field(/The question that asks/).selectOption('May we email you offers?');
    await field('The answer that means yes').fill('Yes');
    await field('The words people see with it').fill('Bloom may email me offers. I can stop it.');
    await h.shot('social-form-consent');
    await button('Save').click();
    await google.getByRole('button', { name: 'Campaign and consent' }).waitFor();
    expect((await send('kim', {})).status).toBe(202);
    expect(listLeadForms(h.app.ctx).find((f) => f.source === 'google')?.leads).toBe(1);
    expect(listContacts(h.app.ctx, { search: 'kim@example.com' }).items).toHaveLength(1);
  });

  it('drafts, approves and ticks off the answer to a review', async () => {
    const { see } = h;
    await h.go('reviews', 'Reviews');
    await see('No reviews yet.');
    await field(/Add reviews from the emails/).check();
    await button('Add a review').click();
    await field(/Who wrote it/).fill('Kim');
    await field('Stars').selectOption('2');
    await h.page.getByRole('textbox', { name: 'Day' }).fill('2026-12-01');
    await field('What it says').fill('The tulips lasted two weeks, but the box was wet.');
    await h.shot('review-add');
    await button('Save review').click();
    await button('Write a draft for me').click();
    await expect
      .poll(() => field('Your answer to Kim').inputValue(), soon)
      .toContain('We are glad the tulips lasted');
    await button('Approve this answer').click();
    await see('approved, not up yet');
    await button('Copy the answer').click();
    await button('Copied').waitFor();
    await h.shot('reviews');
    await phoneWidth('reviews-phone');
    await button('It is up').click();
    await see('answered');
  });

  it('writes an advertising list only of people who agreed to it', async () => {
    const { page, see } = h;
    const { ctx } = h.app;
    const people = ['ann', 'bob'].map((n) => {
      const c = createContact(ctx, { firstName: n, email: `${n}@example.com` });
      subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'x' });
      return c.id;
    });
    await h.go(`contacts/${people[0] ?? ''}`, /ann/);
    await button('They agreed to advertising services').click();
    await field('What exactly did they agree to?').fill('You may show me ads on Facebook');
    await button('Save their yes').click();
    await see(/You may show me ads on Facebook/);
    await h.shot('ad-consent');
    await h.go('social', 'Social and advertising');
    await field('Advertising service').selectOption('meta');
    await button('Count them').click();
    await see(/People in the file:/);
    expect(await page.getByRole('status').first().textContent()).toContain(
      'People in the file: 1.',
    );
    await see('Left out:');
    await h.shot('ad-list');
    await button('Save the file').click();
    await expect
      .poll(
        () =>
          ctx.db
            .prepare("SELECT count(*) FROM audit_log WHERE action = 'ad_list.exported'")
            .pluck()
            .get(),
        soon,
      )
      .toBe(1);
    await button('My sign-up text already asks for it').click();
    await field(/The exact text everyone saw/).fill('Email me, and show me ads on Facebook.');
    await button('This text covers advertising services').click();
    await button('Count them').click();
    await expect
      .poll(async () => (await page.getByRole('status').first().textContent())?.slice(0, 22), soon)
      .toBe('People in the file: 3.');
    await button('That is not so any more').click();
    await button('My sign-up text already asks for it').waitFor();
    await h.go('forms', /./);
    expect(h.errors).toEqual([]);
  });
});
