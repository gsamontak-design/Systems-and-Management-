import { beforeEach, describe, expect, it } from 'vitest';
import { getSubscription, unsubscribe } from '../src/channels/consent.js';
import { createContact, findContactByEmail, getContact } from '../src/crm/contacts.js';
import { receiveWebhook } from '../src/inbound/inbound.js';
import { campaignResults, createCampaign } from '../src/marketing/campaigns.js';
import {
  addGoogleLeadForm,
  addMetaLeadForm,
  checkMetaLeads,
  listLeadForms,
  metaLeadForms,
  readsMetaLeads,
  removeLeadForm,
  updateLeadForm,
} from '../src/marketing/leadForms.js';
import { disconnectSocial } from '../src/marketing/socialNetworks.js';
import { connect, fakeNet, PAGE, type Answer } from './batch6Social.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
});

const CONSENT = {
  question: 'NEWS',
  answer: 'Yes please',
  text: 'May we email you our offers? You can stop at any time.',
};
const lead = (key: string, more: Record<string, unknown> = {}, answers: object = {}) =>
  JSON.stringify({
    lead_id: 'L1',
    google_key: key,
    form_id: 40000000000,
    campaign_id: 123,
    api_version: '1.0',
    something_new: { nobody: 'knows' },
    user_column_data: Object.entries({
      FULL_NAME: 'Kim Lee Park',
      EMAIL: 'Kim@Example.com',
      PHONE_NUMBER: '+442079460001',
      ...answers,
    }).map(([column_id, string_value]) => ({ column_id, string_value, column_name: 'x' })),
    ...more,
  });
const send = (id: string, body: string) =>
  receiveWebhook(ctx, { hookId: id, body, signature: undefined });

describe('Google lead forms', () => {
  it('make a contact with where it came from, once, without marketing consent', () => {
    const spring = createCampaign(ctx, { name: 'Spring' }).id;
    const { form, key } = addGoogleLeadForm(ctx, { name: 'Spring offer', campaignId: spring });
    expect(key.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(listLeadForms(ctx))).not.toContain(key);
    const event = send(form.id, lead(key));
    expect(send(form.id, lead(key)).id).toBe(event.id);
    const kim = findContactByEmail(ctx, 'kim@example.com');
    expect(kim).toMatchObject({
      firstName: 'Kim',
      lastName: 'Lee Park',
      source: 'Google lead form: Spring offer',
    });
    expect(event).toMatchObject({
      type: 'lead.received',
      properties: { form: 'Spring offer', campaign: 'Spring', consent: false },
    });
    expect(getSubscription(ctx, kim?.id ?? '', 'email')).toBeNull();
    expect(campaignResults(ctx, spring)).toMatchObject({ signUps: 1, people: 1 });
    expect(listLeadForms(ctx)[0]).toMatchObject({
      leads: 1,
      questions: ['FULL_NAME', 'EMAIL', 'PHONE_NUMBER'],
    });
  });

  it('refuses a wrong key, and answers it cannot read', () => {
    const { form, key } = addGoogleLeadForm(ctx, { name: 'A' });
    expect(() => send(form.id, lead('guess'))).toThrow('key of this lead form');
    expect(() => send(form.id, 'not data')).toThrow('key of this lead form');
    expect(() => send(form.id, JSON.stringify({ google_key: key }))).toThrow('cannot read');
    expect(() => send('unknown', lead(key))).toThrow('Unknown webhook');
    removeLeadForm(ctx, form.id);
    expect(() => send(form.id, lead(key))).toThrow('Unknown webhook');
    expect(() => {
      removeLeadForm(ctx, form.id);
    }).toThrow('not found');
    expect(ctx.db.prepare('SELECT count(*) FROM contacts').pluck().get()).toBe(0);
  });

  it('marks a test as a test and adds nobody', () => {
    const { form, key } = addGoogleLeadForm(ctx, { name: 'A' });
    expect(send(form.id, lead(key, { is_test: true })).type).toBe('lead.tested');
    expect(listLeadForms(ctx)[0]).toMatchObject({ leads: 0, testedAt: '2026-12-03T00:00:00.000Z' });
    expect(findContactByEmail(ctx, 'kim@example.com')).toBeNull();
  });

  it('subscribes only on the answer that means yes, and keeps the words', () => {
    const { form, key } = addGoogleLeadForm(ctx, { name: 'A' });
    expect(() =>
      updateLeadForm(ctx, form.id, {
        name: 'A',
        campaignId: null,
        consent: { ...CONSENT, text: 'ok' },
      }),
    ).toThrow('copy the words');
    updateLeadForm(ctx, form.id, { name: 'A', campaignId: null, consent: CONSENT });
    send(form.id, lead(key, {}, { NEWS: 'No' }));
    const kim = findContactByEmail(ctx, 'kim@example.com')?.id ?? '';
    expect(getSubscription(ctx, kim, 'email')).toBeNull();
    const yes = send(form.id, lead(key, { lead_id: 'L2' }, { NEWS: ' yes please ' }));
    expect(yes.properties).toMatchObject({ consent: true, consentText: CONSENT.text });
    expect(getSubscription(ctx, kim, 'email')).toMatchObject({
      status: 'subscribed',
      basis: 'consent',
      source: 'lead form: A',
    });
    // The same answer sent again doesn't undo what they chose since.
    unsubscribe(ctx, kim, 'email', 'link');
    send(form.id, lead(key, { lead_id: 'L2' }, { NEWS: 'Yes please' }));
    expect(getSubscription(ctx, kim, 'email')?.status).toBe('unsubscribed');
    updateLeadForm(ctx, form.id, { name: 'B', campaignId: null, consent: null });
    expect(listLeadForms(ctx)[0]?.consentQuestion).toBeNull();
  });

  it('keeps what the business knows, and leads without an email', () => {
    const { form, key } = addGoogleLeadForm(ctx, { name: 'A' });
    const kim = createContact(ctx, { email: 'kim@example.com', firstName: 'Kimberley' }).id;
    send(form.id, lead(key));
    expect(getContact(ctx, kim)).toMatchObject({ firstName: 'Kimberley', lastName: 'Lee Park' });
    const nameless = send(
      form.id,
      lead(key, { lead_id: 'L3' }, { EMAIL: 'broken', FULL_NAME: '', PHONE_NUMBER: '12' }),
    );
    expect(getContact(ctx, nameless.contactId ?? '')).toMatchObject({
      firstName: 'Someone',
      email: null,
    });
    expect(nameless.properties.answers).toMatchObject({ EMAIL: 'broken', PHONE_NUMBER: '12' });
  });
});

describe('leads from Facebook and Instagram', () => {
  const answer = (id: string, at: string, more: Record<string, unknown> = {}) => ({
    ...{ id, created_time: at, campaign_name: 'Autumn' },
    field_data: [
      { name: 'email', values: [`${id}@example.com`] },
      { name: 'full_name', values: ['Ana Silva'] },
      { name: 'which_flowers?', values: ['Roses', 'Tulips'] },
    ],
    ...more,
  });
  const FORMS = {
    leadgen_forms: {
      body: {
        data: [
          { id: '700', name: 'Autumn form' },
          { id: '../x', name: 'Bad' },
        ],
      },
    },
  };

  it('are collected from when the form was added, a page at a time, once', async () => {
    const pages: Record<string, Answer> = {};
    const net = fakeNet({ ...PAGE, ...FORMS, ...pages });
    await expect(metaLeadForms(ctx, net.deps)).rejects.toThrow('Connect Facebook first');
    await connect.facebook(ctx, net.deps);
    expect(await metaLeadForms(ctx, net.deps)).toEqual([
      { id: '700', name: 'Autumn form', added: false },
    ]);
    expect(readsMetaLeads(ctx)).toBe(false);
    await addMetaLeadForm(ctx, '700', net.deps);
    await expect(addMetaLeadForm(ctx, '700', net.deps)).rejects.toThrow('already');
    await expect(addMetaLeadForm(ctx, '999', net.deps)).rejects.toThrow('no such form');
    expect(readsMetaLeads(ctx)).toBe(true);
    const id = listLeadForms(ctx)[0]?.id ?? '';
    updateLeadForm(ctx, id, {
      name: 'Autumn form',
      campaignId: null,
      consent: { ...CONSENT, question: 'news_box', answer: 'Yes' },
    });
    ctx.advance(3 * HOUR);
    net.rules['&after=two'] = {
      body: {
        data: [
          answer('ana', '2026-12-03T01:00:00+0000', {
            custom_disclaimer_responses: [{ checkbox_key: 'news_box', is_checked: '1' }],
          }),
          answer('old', '2026-12-01T01:00:00+0000'),
          { id: 'broken' },
        ],
        paging: { cursors: { after: 'three' } },
      },
    };
    net.rules['700/leads'] = {
      body: {
        data: [
          answer('ben', '2026-12-03T02:00:00+0000', {
            custom_disclaimer_responses: [{ checkbox_key: 'news_box', is_checked: '' }],
          }),
          answer('test', '2026-12-03T02:00:00+0000', {
            field_data: [{ name: 'email', values: ['<test lead: dummy data for email>'] }],
          }),
        ],
        paging: { cursors: { after: 'two' }, next: 'https://elsewhere.example' },
      },
    };
    expect(await checkMetaLeads(ctx, net.deps)).toBe(2);
    expect(await checkMetaLeads(ctx, net.deps)).toBe(0);
    expect(net.to('elsewhere')).toEqual([]);
    expect(decodeURIComponent(net.to('700/leads').at(-1)?.url ?? '')).toContain(
      `"value":${String(Date.parse('2026-12-03T02:00:00Z') / 1000 - 1)}`,
    );
    const ana = findContactByEmail(ctx, 'ana@example.com');
    const ben = findContactByEmail(ctx, 'ben@example.com');
    expect(ana?.source).toBe('Facebook and Instagram lead form: Autumn form');
    expect(getSubscription(ctx, ana?.id ?? '', 'email')?.basis).toBe('consent');
    expect(getSubscription(ctx, ben?.id ?? '', 'email')).toBeNull();
    expect(findContactByEmail(ctx, 'old@example.com')).toBeNull();
    const form = listLeadForms(ctx)[0];
    expect(form).toMatchObject({ leads: 2, problem: null });
    expect(form?.testedAt).not.toBeNull();
    expect(form?.questions).toContain('which_flowers?');
  });

  it('say so when there are more than SAM reads in one look, and keep the newest', async () => {
    const net = fakeNet({
      ...PAGE,
      ...FORMS,
      '700/leads': {
        body: {
          data: [answer('ben', '2099-12-03T02:00:00+0000')],
          paging: { cursors: { after: 'more' }, next: 'https://elsewhere.example' },
        },
      },
    });
    await connect.facebook(ctx, net.deps);
    await addMetaLeadForm(ctx, '700', net.deps);
    await checkMetaLeads(ctx, net.deps);
    expect(listLeadForms(ctx)[0]).toMatchObject({
      leads: 1,
      problem: expect.stringContaining('More than 20,000') as string,
    });
  });

  it('say what is wrong and wait a little', async () => {
    const net = fakeNet({ ...PAGE, ...FORMS, '700/leads': 'offline' });
    await connect.facebook(ctx, net.deps);
    const { id } = await addMetaLeadForm(ctx, '700', net.deps);
    expect(await checkMetaLeads(ctx, net.deps)).toBe(0);
    expect(listLeadForms(ctx)[0]?.problem).toContain('could not be reached');
    await checkMetaLeads(ctx, net.deps);
    expect(net.to('700/leads')).toHaveLength(1);
    ctx.advance(HOUR);
    // Removed while Meta was answering: nothing is kept.
    net.rules['700/leads'] = () => {
      removeLeadForm(ctx, id);
      return { body: { data: [answer('ana', '2026-12-03T00:30:00+0000')] } };
    };
    expect(await checkMetaLeads(ctx, net.deps)).toBe(0);
    expect(findContactByEmail(ctx, 'ana@example.com')).toBeNull();
    disconnectSocial(ctx, 'facebook');
    expect(readsMetaLeads(ctx)).toBe(false);
  });
});
