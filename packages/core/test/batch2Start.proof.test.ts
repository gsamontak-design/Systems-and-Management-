import { describe, expect, it } from 'vitest';
import { proofOfChange, proveText } from '../src/ai/proof.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { createInvoice, issueInvoice } from '../src/revenue/invoices.js';
import { createProduct } from '../src/revenue/products.js';
import { createQuote } from '../src/revenue/quotes.js';
import { createArticle, setArticlePublished } from '../src/service/knowledge.js';
import { addKnowledgeFile } from '../src/service/knowledgeFiles.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

function shop() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom Florist',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    publicBaseUrl: 'https://www.bloom.example',
    defaultCurrency: 'GBP',
    businessHours: { days: [1, 2], start: '09:00', end: '17:00' },
  });
  createProduct(ctx, { name: 'Rose bouquet', unitPrice: 45, description: 'Twelve red roses' });
  const article = createArticle(ctx, {
    title: 'Refunds',
    body: 'We refund any order within 30 days.',
  });
  setArticlePublished(ctx, article.id, true);
  addKnowledgeFile(ctx, {
    name: 'Delivery.txt',
    data: 'Delivery in the city is free on Fridays.',
    audience: 'team',
  });
  const company = createCompany(ctx, { name: 'Lee & Co' });
  const ann = createContact(ctx, {
    email: 'ann@lee.example',
    firstName: 'Ann',
    lastName: 'Lee',
    companyId: company.id,
  });
  return { ctx, ann };
}
const labels = (claims: { text: string; sources: { label: string }[] }[]) =>
  claims.map((c) => [c.text, c.sources.map((s) => s.label)]);

describe('where the AI got it from', () => {
  it('links each claim to its source and marks the ones without', () => {
    const { ctx } = shop();
    const text = `Hi {{firstName | there}},

A rose bouquet costs £45. Get 45% off the rose bouquet! You get a refund within 30 days.
Delivery in the city is free. We always win every flower award.
See https://www.bloom.example. See www.evil.example/45. Speak soon`;
    expect(labels(proveText(ctx, text))).toEqual([
      ['A rose bouquet costs £45.', ['Price list: Rose bouquet']],
      ['Get 45% off the rose bouquet!', []],
      ['You get a refund within 30 days.', ['Help article “Refunds”']],
      ['Delivery in the city is free.', ['File “Delivery.txt”']],
      ['We always win every flower award.', []],
      ['See https://www.bloom.example.', ['Your business details']],
      ['See www.evil.example/45.', []],
    ]);
    expect(proveText(ctx, 'Hi Ann, how are you?')).toEqual([]);
  });

  it('knows the customer’s own quotes, invoices and deals', () => {
    const { ctx, ann } = shop();
    const line = { name: 'Table flowers', unitPrice: 250, quantity: 1 };
    createQuote(ctx, { title: 'Spring wedding', contactId: ann.id, lines: [line] });
    issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: ann.id, lines: [{ ...line, unitPrice: 80 }] }).id,
    );
    createDeal(ctx, { name: 'Garden party', amount: 900, contactId: ann.id });
    const claims = proveText(
      ctx,
      'Your invoice of £80.00 is due 17 December 2026. The wedding quote is £250. The garden party is £900. Your invoice is £81.',
      ann.id,
    );
    expect(labels(claims).map(([, l]) => l)).toEqual([
      ['Invoice INV-1001'],
      ['Quote Q-1001'],
      ['Deal “Garden party”'],
      [],
    ]);
    expect(claims[0]?.sources[0]).toMatchObject({ screen: 'money' });
  });

  it('checks who a quote is for and its price', () => {
    const { ctx, ann } = shop();
    const quote = (args: Record<string, unknown>) =>
      labels(proofOfChange(ctx, 'create_quote', { contact: 'ann@lee.example', ...args }));
    expect(quote({ item: 'rose bouquet' })).toEqual([
      ['Customer: Ann Lee', ['Ann Lee']],
      ['What is sold: Rose bouquet', ['Price list: Rose bouquet']],
      ['Price for one: £45.00', ['Price list: Rose bouquet']],
    ]);
    expect(quote({ item: 'rose bouquet', price: 40 })[2]).toEqual([
      'Price for one: £40.00 (your price is £45.00)',
      [],
    ]);
    expect(quote({ item: 'A castle', price: 40, quantity: 2 }).slice(1)).toEqual([
      ['What is sold: A castle', []],
      ['Price for one: £40.00', []],
    ]);
    expect(quote({ item: 'A castle' })[2]).toEqual(['Price for one: no price', []]);
    expect(labels(proofOfChange(ctx, 'create_invoice', { contact: 'nobody', item: 'x' }))).toEqual([
      ['Customer: nobody', []],
    ]);
    const bare = createContact(ctx, { email: 'solo@x.example' });
    expect(
      labels(proofOfChange(ctx, 'create_invoice', { contact: bare.id, item: 'x' }))[0],
    ).toEqual(['Customer: solo@x.example', ['solo@x.example']]);
    expect(labels(proveText(ctx, 'We open at 9.', bare.id))).toEqual([
      ['We open at 9.', ['Your business details']],
    ]);
    expect(ann.id).not.toBe(bare.id);
  });

  it('reads the words of emails and posts, and nothing else', () => {
    const { ctx } = shop();
    expect(
      proofOfChange(ctx, 'draft_email', { subject: 'Free delivery', body: 'Roses for £45!' }),
    ).toHaveLength(2);
    expect(proofOfChange(ctx, 'draft_social_post', { text: 'Roses for £45!' })).toHaveLength(1);
    expect(proofOfChange(ctx, 'create_task', { title: 'Call at 9' })).toEqual([]);
  });
});
