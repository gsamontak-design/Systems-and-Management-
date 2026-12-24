import { describe, expect, it } from 'vitest';
import { listMail, listLeadForms, saveRelayConnection } from '@sam/core';
import { createBackground } from '../src/connections.js';
import { byKey } from '../src/publicApi/routes.js';
import { OPERATIONS } from '../src/api.js';
import { BOT, BOT_KEY, BSKY, fakeNet, JPEG, PAGE } from '../../core/test/batch6Social.fakes.js';
import { owner, teammate } from './kit.js';

const NOW = Date.parse('2026-12-03T00:00:00Z') / 1000;
const message = (n: number, text: string) => ({
  update_id: n,
  message: {
    ...{ message_id: n, date: NOW, text },
    from: { id: 42, first_name: 'Ana' },
    chat: { id: 42, type: 'private' },
  },
});

async function start() {
  const net = fakeNet({
    ...BSKY,
    ...PAGE,
    ...BOT,
    createRecord: { body: { uri: 'at://a/b/c' } },
    getPosts: { body: { posts: [{ likeCount: 2 }] } },
    getUpdates: { body: { result: [message(1, 'Do you deliver?')] } },
    sendMessage: { body: { result: { message_id: 2 } } },
    leadgen_forms: { body: { data: [{ id: '700', name: 'Autumn' }] } },
    '700/leads': { body: { data: [] } },
  });
  const fetch = net.fetch;
  const o = await owner({ fetch });
  const bg = createBackground(o.ctx, { model: null, deps: { fetch } });
  return { ...o, net, bg };
}

describe('social networks over the API', () => {
  it('puts a planned post up from the background job and shows it with its campaign', async () => {
    const { ok, call, ctx, bg, net } = await start();
    await bg.runJob('social');
    expect(net.asked).toEqual([]);
    const keys = { handle: 'bloom.bsky.social', password: 'abcd-efgh-ijkl-mnop' };
    const accounts = await ok('connectSocial', { network: 'bluesky', keys });
    expect(JSON.stringify(accounts)).not.toContain('abcd');
    const campaign = await ok<{ id: string }>('createCampaign', { campaign: { name: 'Spring' } });
    const picture = await ok<{ id: string }>('addEmailPicture', {
      ...{ name: 'a.jpg', data: JPEG.toString('base64') },
    });
    const post = await ok<{ id: string }>('createSocialPost', {
      post: {
        ...{ channel: 'bluesky', text: 'Tulips!', plannedFor: '2026-12-03T00:00:00Z' },
        ...{ campaignId: campaign.id, pictureId: picture.id },
      },
    });
    net.rules.uploadBlob = { body: { blob: {} } };
    expect(await ok('socialPostTools', { id: post.id })).toMatchObject({
      ...{ blocker: null, needsApproval: false },
      picture: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) as unknown },
    });
    await ok('letSamPost', { id: post.id, on: true });
    await bg.runJob('social');
    await bg.runJob('social');
    expect(net.to('createRecord')).toHaveLength(1);
    expect(await ok('campaign', { id: campaign.id })).toMatchObject({
      social: { posts: [{ text: 'Tulips!', likes: 2 }], totals: { likes: 2, reach: null } },
    });
    expect(await ok('socialPostTools', { id: post.id })).toMatchObject({ blocker: null });
    const byHand = await ok<{ id: string }>('createSocialPost', {
      post: { channel: 'linkedin', text: 'Hi', plannedFor: '2026-12-05T00:00:00Z' },
    });
    expect((await ok('socialPostTools', { id: byHand.id })).blocker).toContain('a person');
    expect((await call('socialPostTools', { id: 'none' })).status).toBe(404);
    expect(
      ctx.db.prepare("SELECT count(*) FROM audit_log WHERE details LIKE '%abcd-%'").pluck().get(),
    ).toBe(0);
    expect(await ok('disconnectSocial', { network: 'bluesky' })).toEqual([]);
  });

  it('answers Telegram from the inbox and from a ticket', async () => {
    const { ok, ctx, bg, net } = await start();
    await ok('connectSocial', { network: 'telegram', keys: { token: BOT_KEY } });
    await ok('setSocialInbox', { network: 'telegram', on: true });
    await bg.runJob('social');
    const id = listMail(ctx, { channel: 'telegram' }).items[0]?.id ?? '';
    expect(await ok('socialAnswering', { id })).toMatchObject({ closed: null });
    await ok('replyToSocial', { id, reply: { body: 'We do' } });
    const ticket = await ok<{ id: string }>('ticketFromMail', { id, ticket: {} });
    expect(
      await ok('replyToTicket', { id: ticket.id, reply: { body: 'On Friday' } }),
    ).toMatchObject({ sentBy: 'social' });
    expect(net.to('sendMessage')).toHaveLength(2);
  });

  it('gives Google its address and takes its leads at it', async () => {
    const { ok, ctx, base, bg } = await start();
    expect(await ok('leadForms')).toMatchObject({ forms: [], address: null, facebook: false });
    saveRelayConnection(ctx, {
      ...{ url: 'https://relay.example', siteId: 'site_abcdefghijklmnop', pullKey: 'k'.repeat(32) },
    });
    expect((await ok('leadForms')).address).toBe(
      'https://relay.example/s/site_abcdefghijklmnop/hooks/',
    );
    const { form, key } = await ok<{ form: { id: string }; key: string }>('addGoogleLeadForm', {
      name: 'Spring',
    });
    const send = (google_key: string) =>
      fetch(`${base}/hooks/${form.id}`, {
        method: 'POST',
        body: JSON.stringify({
          ...{ lead_id: 'L1', google_key },
          user_column_data: [{ column_id: 'EMAIL', string_value: 'kim@example.com' }],
        }),
      });
    expect((await send('wrong')).status).toBe(401);
    expect((await send(key)).status).toBe(202);
    expect(listLeadForms(ctx)[0]?.leads).toBe(1);
    await ok('updateLeadForm', {
      id: form.id,
      form: { name: 'Summer', campaignId: null, consent: null },
    });
    await ok('removeLeadForm', { id: form.id });
    await ok('connectSocial', { network: 'facebook', keys: { token: 'page-key' } });
    expect(await ok('metaLeadForms')).toEqual([{ id: '700', name: 'Autumn', added: false }]);
    await ok('addMetaLeadForm', { remoteId: '700' });
    await bg.runJob('social');
    expect(listLeadForms(ctx)[0]).toMatchObject({ problem: null, source: 'meta' });
  });

  it('keeps reviews, advertising consent and lists', async () => {
    const { ok, call } = await start();
    const review = {
      ...{ site: 'google', author: 'Kim', stars: 5, body: 'Lovely' },
      ...{ reviewedOn: '2026-12-01', url: null },
    };
    const { id } = await ok<{ id: string }>('saveReview', { review });
    expect((await call('draftReviewAnswer', { id })).status).not.toBe(200);
    await ok('approveReviewAnswer', { id, answer: 'Thank you!' });
    await ok('markReviewAnswered', { id });
    await ok('setKeepReviewEmails', { on: true });
    expect(await ok('reviews')).toMatchObject({
      ...{ fromEmails: true, page: null },
      reviews: [{ status: 'answered', approvedByName: 'Sam' }],
    });
    await ok('deleteReview', { id });

    const kim = await ok<{ id: string }>('createContact', {
      contact: { firstName: 'Kim', email: 'kim@example.com' },
    });
    await ok('subscribe', {
      contactId: kim.id,
      subscription: { channel: 'email', basis: 'consent', source: 'x' },
    });
    expect(await ok('adConsent', { contactId: kim.id })).toBeNull();
    await ok('setAdConsent', { contactId: kim.id, agreed: true, words: 'Ads are fine' });
    expect(await ok('adConsent', { contactId: kim.id })).toMatchObject({
      source: 'written down by Sam',
    });
    const list = { service: 'linkedin', use: 'show', listId: null };
    const { people } = await ok<{ people: number }>('checkAdList', { list });
    const file = await ok<{ csv: string }>('exportAdList', { list });
    expect(file.csv.trim().split('\r\n')).toHaveLength(people + 1);
    await ok('setConsentCoversAds', { words: 'Email me, and show me ads on social networks.' });
    expect(await ok('consentCoversAds')).toMatchObject({ by: 'Sam' });
    expect(await ok('setConsentCoversAds', { words: null })).toBeNull();
  });

  it('leaves accounts, keys and lists to the people in charge, never to a program', async () => {
    const { ctx, base } = await start();
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('connectSocial', { network: 'bluesky', keys: {} })).toBe(403);
    expect(await staff('leadForms')).toBe(403);
    expect(
      await staff('exportAdList', { list: { service: 'google', use: 'show', listId: null } }),
    ).toBe(403);
    expect(await staff('socialAccounts')).toBe(200);
    for (const name of ['letSamPost', 'connectSocial', 'approveReviewAnswer', 'exportAdList']) {
      const op = OPERATIONS[name];
      expect(op !== undefined && byKey(name, op)).toBe(false);
    }
  });
});
