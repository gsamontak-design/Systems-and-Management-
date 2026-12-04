import { describe, expect, it } from 'vitest';
import { subscribe } from '../src/channels/consent.js';
import { composeEmail, sendEmail, type EmailTransport } from '../src/channels/email.js';
import { createTemplate, updateTemplate } from '../src/channels/templates.js';
import {
  contactTopics,
  createTopic,
  deleteTopic,
  getTopic,
  listTopics,
  saveTopicChoices,
  topicBlocker,
} from '../src/channels/topics.js';
import { createContact } from '../src/crm/contacts.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const transport: EmailTransport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };

describe('email topics and the preferences page', () => {
  it('lets people turn off one kind of email and keep the rest', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
      publicBaseUrl: 'https://bloom.example',
    });
    const news = createTopic(ctx, { name: 'Newsletter', description: 'Monthly news' });
    const offers = createTopic(ctx, { name: 'Offers!' });
    expect(offers.key).toBe('offers');
    expect(createTopic(ctx, { name: '!!!' }).key).toBe('topic');
    expect(createTopic(ctx, { name: 'Offers?' }).key).toBe('offers_2');
    expect(() => createTopic(ctx, { name: 'newsletter' })).toThrow('already a topic');
    expect(listTopics(ctx).map((t) => t.name)).toEqual(['!!!', 'Newsletter', 'Offers!', 'Offers?']);
    deleteTopic(ctx, 'topic');
    deleteTopic(ctx, 'offers_2');
    expect(() => getTopic(ctx, 'topic')).toThrow();

    const ann = createContact(ctx, { email: 'ann@mail.example' });
    subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'form' });
    expect(() =>
      createTemplate(ctx, { name: 'X', subject: 'X', body: 'x', topic: 'nope' }),
    ).toThrow('no email topic');
    const tNews = createTemplate(ctx, {
      name: 'News',
      subject: 'News',
      body: 'x',
      topic: news.key,
    });
    const tOffer = createTemplate(ctx, {
      name: 'Offer',
      subject: 'Offer',
      body: 'x',
      topic: offers.key,
    });
    expect(updateTemplate(ctx, tOffer.id, { name: 'Sale' }).topic).toBe('offers');
    expect(updateTemplate(ctx, tOffer.id, { topic: null }).topic).toBeNull();
    updateTemplate(ctx, tOffer.id, { topic: offers.key });

    // The link in the email now offers a choice.
    expect(composeEmail(ctx, tNews.id, ann.id, 'm1').text).toContain(
      'Unsubscribe or choose which emails you get',
    );
    saveTopicChoices(ctx, ann.id, [news.key], 'preferences page');
    saveTopicChoices(ctx, ann.id, [news.key], 'preferences page'); // no change
    expect(contactTopics(ctx, ann.id).map((t) => [t.key, t.wanted])).toEqual([
      ['newsletter', true],
      ['offers', false],
    ]);
    expect(topicBlocker(ctx, ann.id, null)).toBeNull();
    expect(
      (await sendEmail(ctx, transport, { contactId: ann.id, templateId: tNews.id })).status,
    ).toBe('sent');
    const blocked = await sendEmail(ctx, transport, { contactId: ann.id, templateId: tOffer.id });
    expect(blocked).toMatchObject({
      status: 'suppressed',
      statusReason: 'the contact turned off "Offers!" emails',
    });
    // Service messages still go.
    const receipt = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'R',
      body: 'x',
      kind: 'transactional',
      topic: offers.key,
    });
    expect(
      (await sendEmail(ctx, transport, { contactId: ann.id, templateId: receipt.id })).status,
    ).toBe('sent');
    saveTopicChoices(ctx, ann.id, [news.key, offers.key], 'team');
    expect(contactTopics(ctx, ann.id).every((t) => t.wanted)).toBe(true);
  });
});
