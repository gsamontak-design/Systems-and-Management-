import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { subscribe, unsubscribe } from '../src/channels/consent.js';
import { createContact, getContact, setContactArchived } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import { createSegment } from '../src/crm/segments.js';
import { createForm, submitForm } from '../src/forms/forms.js';
import {
  checkAdList,
  consentCoversAds,
  exportAdList,
  getAdConsent,
  setAdConsent,
  setConsentCoversAds,
  type AdListInput,
  type AdService,
} from '../src/marketing/adLists.js';
import { listAudit } from '../src/team/audit.js';
import { makeCtx, type TestCtx } from './helpers.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
  ctx.actor = { kind: 'user', id: 'u1', name: 'Sam' };
});

const person = (email: string | null, more: { phone?: string } = {}) =>
  createContact(ctx, { firstName: 'Kim', ...(email === null ? {} : { email }), ...more }).id;
const agreed = (email: string, more: { phone?: string } = {}) => {
  const id = person(email, more);
  subscribe(ctx, id, { channel: 'email', basis: 'consent', source: 'test' });
  setAdConsent(ctx, id, { agreed: true, words: 'Ads are fine', source: 'test' });
  return id;
};
const all = (service: AdService): AdListInput => ({ service, use: 'show', listId: null });

describe('advertising lists', () => {
  it('hold only people who agreed to both, and say who is left out and why', () => {
    agreed('yes@example.com');
    const interest = agreed('interest@example.com');
    subscribe(ctx, interest, { channel: 'email', basis: 'legitimate_interest', source: 'x' });
    subscribe(ctx, person('mail-only@example.com'), {
      ...{ channel: 'email', basis: 'consent', source: 'x' },
    });
    person('stranger@example.com');
    person(null, { phone: '+442079460001' });
    unsubscribe(ctx, agreed('left@example.com'), 'email', 'link');
    setAdConsent(ctx, agreed('no-ads@example.com'), { agreed: false, words: 'No', source: 'x' });
    setContactArchived(ctx, agreed('gone@example.com'), true);
    const check = checkAdList(ctx, all('meta'));
    expect(check).toEqual({
      ...{ people: 1, phones: 0 },
      leftOut: [
        { why: 'said no, or unsubscribed', people: 2 },
        { why: 'have no email address SAM may use', people: 1 },
        { why: 'have not agreed to marketing email', people: 2 },
        { why: 'have not agreed to advertising services', people: 1 },
      ],
    });
    const file = exportAdList(ctx, { ...all('meta'), use: 'leaveOut' });
    expect(file.csv).toBe(`email,phone\r\n${sha('yes@example.com')},\r\n`);
    expect(file.name).toBe('meta-leave-out-2026-12-03.csv');
    const [entry] = listAudit(ctx, {}).items;
    expect(entry).toMatchObject({
      action: 'ad_list.exported',
      actorName: 'Sam',
      summary:
        'Made an advertising list for Facebook and Instagram from “Everyone”: 1 person to leave out',
    });
  });

  it('writes addresses the way each service wants them before scrambling', () => {
    agreed('Kim.Lee+shop@Gmail.com', { phone: '+44 20 7946 0001' });
    agreed('ana@example.com', { phone: '020 7946 0002' });
    const stop = agreed('stop@example.com', { phone: '+442079460003' });
    unsubscribe(ctx, stop, 'sms', 'STOP');
    const lines = (service: AdService) => exportAdList(ctx, all(service)).csv.trim().split('\r\n');
    const [plain, ana, noTexts] = [
      'kim.lee+shop@gmail.com',
      'ana@example.com',
      'stop@example.com',
    ].map(sha);
    expect(lines('google')).toEqual([
      'Email,Phone',
      `${sha('kimlee@gmail.com')},${sha('+442079460001')}`,
      `${String(ana)},`,
      `${String(noTexts)},`,
    ]);
    expect(lines('meta')[1]).toBe(`${String(plain)},${sha('442079460001')}`);
    expect(lines('linkedin')).toEqual(['email', plain, ana, noTexts]);
    expect(lines('microsoft')[0]).toBe('Email');
    expect(checkAdList(ctx, all('google')).phones).toBe(1);
  });

  it('can start from one list, and makes no empty file', () => {
    agreed('a@example.com');
    agreed('b@shop.example');
    const list = createSegment(ctx, {
      name: 'Shops',
      filter: { field: 'email', op: 'ends_with', value: 'shop.example' },
    }).id;
    expect(checkAdList(ctx, { ...all('google'), listId: list }).people).toBe(1);
    const none = createSegment(ctx, {
      name: 'None',
      filter: { field: 'email', op: 'eq', value: 'x@y.example' },
    }).id;
    expect(() => exportAdList(ctx, { ...all('google'), listId: none })).toThrow('Nobody');
  });

  it('takes the owner’s word that the sign-up text covers it, but a no stays a no', () => {
    const a = person('a@example.com');
    subscribe(ctx, a, { channel: 'email', basis: 'consent', source: 'x' });
    expect(() => setConsentCoversAds(ctx, 'too short')).toThrow('copy the whole text');
    expect(() => setConsentCoversAds({ ...ctx, actor: undefined }, null)).toThrow('Only a person');
    setConsentCoversAds(ctx, 'Yes, email me and show me ads on Google and Facebook.');
    expect(consentCoversAds(ctx)?.by).toBe('Sam');
    expect(checkAdList(ctx, all('google')).people).toBe(1);
    setAdConsent(ctx, a, { agreed: false, words: 'Phoned', source: 'x' });
    expect(checkAdList(ctx, all('google')).people).toBe(0);
    expect(setConsentCoversAds(ctx, null)).toBeNull();
  });

  it('keeps a no when contacts are merged, and goes with their data', () => {
    const a = agreed('a@example.com');
    const b = agreed('b@example.com');
    setAdConsent(ctx, b, { agreed: false, words: 'No', source: 'x' });
    mergeContacts(ctx, a, b);
    expect(getAdConsent(ctx, a)?.agreed).toBe(false);
    expect(exportContactData(ctx, a).advertisingConsent).toMatchObject({ agreed: 0 });
    eraseContact(ctx, a, erasureConfirmation(getContact(ctx, a)));
    expect(ctx.db.prepare('SELECT count(*) FROM ad_consents').pluck().get()).toBe(0);
  });

  it('asks on a form with its own tick box', () => {
    const email = {
      key: 'email',
      label: 'Email',
      type: 'email' as const,
      saveTo: 'email' as const,
      required: true,
    };
    const box = { key: 'ads', label: 'You may match me for ads', saveTo: 'ads' as const };
    expect(() =>
      createForm(ctx, { id: 'bad', name: 'Bad', fields: [email, { ...box, type: 'text' }] }),
    ).toThrow('must be a tick box');
    createForm(ctx, { id: 'news', name: 'News', fields: [email, { ...box, type: 'checkbox' }] });
    const no = submitForm(ctx, 'news', { email: 'a@example.com', ads: '' }, { key: '1' });
    expect(getAdConsent(ctx, no.contactId ?? '')).toBeNull();
    const yes = submitForm(ctx, 'news', { email: 'b@example.com', ads: 'on' }, { key: '2' });
    expect(getAdConsent(ctx, yes.contactId ?? '')).toMatchObject({
      ...{ agreed: true, words: 'You may match me for ads', source: 'form: News' },
    });
    expect(yes.properties.answers).toEqual({ ads: true });
  });
});
