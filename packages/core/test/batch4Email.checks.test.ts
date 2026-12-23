import { describe, expect, it } from 'vitest';
import {
  emailCheck,
  linkFindings,
  riskyWords,
  subjectFindings,
} from '../src/channels/emailCheck.js';
import { preferenceLink } from '../src/channels/preferenceLink.js';
import { createSavedBlock } from '../src/channels/savedBlocks.js';
import { createTemplate, getTemplate, updateTemplate } from '../src/channels/templates.js';
import { createTopic, receiveTopicChoices, saveTopicChoices } from '../src/channels/topics.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { defineCustomField, listCustomFields } from '../src/crm/customFields.js';
import { addPersonalDetail, personalDetails } from '../src/crm/personalDetails.js';
import { countContacts } from '../src/crm/segments.js';
import { updateContact } from '../src/crm/contacts.js';
import { createForm } from '../src/forms/forms.js';
import {
  createFolder,
  deleteFolder,
  listFolders,
  moveToFolder,
  renameFolder,
} from '../src/marketing/folders.js';
import { verifyTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import { saveToField } from '../src/workflows/aiSteps.js';
import { makeCtx } from './helpers.js';

const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 Market St',
};

describe('folders', () => {
  it('sort emails, forms and pages without changing them', () => {
    const ctx = makeCtx();
    const t = createTemplate(ctx, { name: 'T', subject: 'S', body: 'Hi', kind: 'marketing' });
    const f = createForm(ctx, {
      id: 'f',
      name: 'F',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
    const spring = createFolder(ctx, ' Spring ');
    expect(() => createFolder(ctx, 'Spring')).toThrow(/already a folder/);
    expect(() => createFolder(ctx, '')).toThrow();
    ctx.advance(1000);
    moveToFolder(ctx, 'email', t.id, spring.id);
    moveToFolder(ctx, 'form', f.id, spring.id);
    expect(getTemplate(ctx, t.id).updatedAt).toBe(t.updatedAt);
    expect(listFolders(ctx, 'email')).toEqual({
      folders: [{ id: spring.id, name: 'Spring', count: 1, total: 2 }],
      placed: { [t.id]: spring.id },
    });
    expect(listFolders(ctx, 'page').folders[0]).toMatchObject({ count: 0, total: 2 });
    renameFolder(ctx, spring.id, 'Spring');
    expect(renameFolder(ctx, spring.id, 'Summer').name).toBe('Summer');
    moveToFolder(ctx, 'form', f.id, null);
    expect(listFolders(ctx, 'form').placed).toEqual({});
    expect(() => {
      moveToFolder(ctx, 'email', 'nope', spring.id);
    }).toThrow(/not found/);
    expect(() => {
      moveToFolder(ctx, 'email', t.id, 'nope');
    }).toThrow(/not found/);
    deleteFolder(ctx, spring.id);
    expect(listFolders(ctx, 'email')).toEqual({ folders: [], placed: {} });
    expect(getTemplate(ctx, t.id).name).toBe('T');
  });
});

describe('the check before sending', () => {
  it('reads subjects, words and links', () => {
    expect(subjectFindings('RE: BIG SALE TODAY!! ' + 'x'.repeat(5)).map((f) => f.level)).toEqual([
      'fix',
      'look',
      'fix',
    ]);
    expect(subjectFindings('A long one '.repeat(8))).toHaveLength(1);
    expect(subjectFindings('Your NHS order, {{firstName | THERE EVERYONE}}')).toEqual([]);
    expect(riskyWords('ACT NOW, it is guaranteed; the winners')).toEqual(['act now', 'guaranteed']);
    const a = (url: string, label: string) => `<a href="${url}">${label}</a>`;
    expect(
      linkFindings(
        [
          a('https://evil.example/x', '<strong>www.bank.example</strong>'),
          a('https://shop.bloom.example/x', 'bloom.example'),
          a('https://bit.ly/x', 'Offer'),
          a('http://10.0.0.1/x', 'Here'),
          a('https://bloom.example', 'Fine'),
        ].join(' '),
      ).map((f) => f.text.slice(0, 40)),
    ).toEqual([
      'The link “www.bank.example” shows one si',
      'The link “Here” goes to a number, not a ',
      'Shortened links (bit.ly) hide where they',
      'The link “Here” is not secure (http). Us',
    ]);
  });

  it('looks at the whole email as it would be sent', () => {
    const ctx = makeCtx();
    const make = (body: string, subject = 'Spring flowers') =>
      createTemplate(ctx, { name: subject + body.slice(0, 40), subject, body, kind: 'marketing' })
        .id;
    const words = (id: string) =>
      emailCheck(ctx, id)
        .findings.map((f) => f.text)
        .join('\n');
    const plain = make('Our spring flowers have arrived. Come and see them.');
    expect(words(plain)).toContain('business details are missing');
    saveSettings(ctx, BUSINESS);
    expect(words(plain)).toContain('only unsubscribe by replying');
    saveSettings(ctx, { ...BUSINESS, publicBaseUrl: 'https://go.bloom.example' });
    expect(emailCheck(ctx, plain)).toEqual({ findings: [], kilobytes: 1 });

    defineCustomField(ctx, { objectType: 'contact', key: 'page', label: 'Page', type: 'text' });
    const b = createSavedBlock(ctx, { name: 'B', body: 'Act now {{firstName}}' });
    const messy = words(
      make(
        `:: saved ${b.id}\n\n>> [Mine]({{custom.page}})\n\n[Bad](https://x{{custom.page}}/y)\n\n{{deal.name}} {{ticket.number | 1}}`,
      ),
    );
    expect(messy).toContain('“act now”');
    expect(messy).toContain('“firstName”');
    expect(messy).not.toContain('“firstName”, “custom.page”');
    expect(messy).toContain('Nobody will get the link “Bad”');
    expect(messy).toContain('won’t get the link “Mine”');
    expect(messy).toContain('a deal and a ticket');
    expect(words(make('![](https://bloom.example/a.png)'))).toMatch(
      /mostly pictures[^]*no description/,
    );
    const long = emailCheck(ctx, make('word '.repeat(9_000)));
    // Under 100 KB of words is fine; a lot of design on top is what makes one too long.
    expect(long.kilobytes).toBeLessThanOrEqual(100);
    const big = emailCheck(ctx, make('**a** '.repeat(8_000)));
    expect(big.findings[0]).toMatchObject({ level: 'fix' });
    expect(big.findings[0]?.text).toContain('Gmail cuts off');
    updateTemplate(ctx, plain, { kind: 'transactional' });
    expect(emailCheck(ctx, plain).findings).toEqual([]);
  });
});

describe('one person’s preferences link', () => {
  it('is short on this computer’s own address, and null without one', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    saveSettings(ctx, BUSINESS);
    expect(preferenceLink(ctx, ann.id)).toEqual({ url: null, topics: false });
    saveSettings(ctx, { ...BUSINESS, publicBaseUrl: 'https://go.bloom.example/' });
    expect(preferenceLink(ctx, ann.id).topics).toBe(false);
    createTopic(ctx, { name: 'News' });
    const { url, topics } = preferenceLink(ctx, ann.id);
    expect(topics).toBe(true);
    expect(url).toMatch(/^https:\/\/go\.bloom\.example\/u\//);
    expect(verifyTrackingToken(ctx, url?.split('/u/')[1] ?? '')).toEqual({
      kind: 'unsubscribe',
      contactId: ann.id,
      messageId: 'preferences',
    });
    const bo = createContact(ctx, { phone: '+442079460001' });
    expect(() => preferenceLink(ctx, bo.id)).toThrow(/no email/);
    expect(() => {
      receiveTopicChoices(ctx, { token: 'x.y', on: [], off: [] });
    }).toThrow(/not genuine/);
    saveTopicChoices(ctx, ann.id, ['news'], 'x');
  });
});

describe('birthday, age and gender', () => {
  it('are plain fields to ask for, usable in lists, and never filled in by the AI', () => {
    const ctx = makeCtx();
    expect(personalDetails(ctx).map((d) => d.added)).toEqual([false, false, false]);
    for (const key of ['birthday', 'age_range', 'gender', 'gender', 'other'])
      addPersonalDetail(ctx, key);
    expect(personalDetails(ctx).every((d) => d.added)).toBe(true);
    expect(listCustomFields(ctx, 'contact')).toHaveLength(3);
    const ann = createContact(ctx, { email: 'ann@x.example' });
    expect(getContact(ctx, ann.id).custom).toEqual({});
    updateContact(ctx, ann.id, {
      custom: { birthday: '1990-05-01', age_range: '35 to 44', gender: 'a woman' },
    });
    expect(countContacts(ctx, { field: 'custom.age_range', op: 'eq', value: '35 to 44' })).toBe(1);
    for (const key of ['birthday', 'age_range', 'gender'])
      expect(() => {
        saveToField(ctx, ann.id, key, 'x');
      }).toThrow(/AI can’t/);
  });
});
