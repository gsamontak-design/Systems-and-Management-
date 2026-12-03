import { describe, expect, it } from 'vitest';
import { isSamError, type SamError } from '../src/errors.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import {
  articleHtml,
  articleLinks,
  createArticle,
  deleteArticle,
  getArticle,
  listArticles,
  publishHelpCentre,
  recordArticleFeedback,
  searchArticles,
  setArticlePublished,
  slugify,
  updateArticle,
} from '../src/service/knowledge.js';
import { renderBody } from '../src/channels/templates.js';
import { makeCtx, type TestCtx } from './helpers.js';

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

function seed(ctx: TestCtx) {
  const refunds = createArticle(ctx, {
    title: 'How do I get a refund?',
    body: '## Refunds\n\nWe refund any order within **30 days**.\n\n1. Reply to your receipt\n2. Send the item back',
    category: 'Orders',
    tags: ['money'],
  });
  const delivery = createArticle(ctx, {
    title: 'Delivery times',
    body: 'Flowers arrive the next day. Refunded orders are collected by the courier.',
    category: 'Orders',
  });
  const care = createArticle(ctx, {
    title: 'Caring for roses',
    body: 'Trim stems and change the water daily.',
  });
  return { refunds, delivery, care };
}

describe('writing articles', () => {
  it('creates, changes, publishes and deletes articles with tidy addresses', () => {
    const ctx = makeCtx();
    const { refunds, care } = seed(ctx);
    expect(refunds).toMatchObject({
      slug: 'how-do-i-get-a-refund',
      status: 'draft',
      tags: ['money'],
    });
    expect(createArticle(ctx, { title: 'How do I get a refund?', body: 'x' }).slug).toBe(
      'how-do-i-get-a-refund-2',
    );
    expect(slugify('Crème brûlée & café!')).toBe('creme-brulee-cafe');
    expect(slugify('!!!')).toBe('article');
    expect(
      err(() => createArticle(ctx, { title: 'x', body: 'y', slug: 'caring-for-roses' })).code,
    ).toBe('CONFLICT');
    expect(err(() => createArticle(ctx, { title: 'x', body: 'y', slug: 'Bad Slug' })).code).toBe(
      'VALIDATION',
    );
    ctx.advance(1000);
    const u = updateArticle(ctx, care.id, {
      title: 'Rose care',
      slug: 'rose-care',
      category: 'Care',
      tags: ['roses'],
    });
    expect(u).toMatchObject({
      title: 'Rose care',
      slug: 'rose-care',
      category: 'Care',
      tags: ['roses'],
    });
    expect(updateArticle(ctx, care.id, { category: null }).category).toBeNull();
    expect(updateArticle(ctx, care.id, { slug: 'rose-care' }).slug).toBe('rose-care');
    expect(err(() => updateArticle(ctx, care.id, { slug: 'delivery-times' })).code).toBe(
      'CONFLICT',
    );
    const pub = setArticlePublished(ctx, refunds.id, true);
    expect(pub).toMatchObject({ status: 'published', publishedAt: '2026-12-03T00:00:01.000Z' });
    ctx.advance(1000);
    expect(setArticlePublished(ctx, refunds.id, true).publishedAt).toBe('2026-12-03T00:00:01.000Z');
    expect(setArticlePublished(ctx, care.id, false).publishedAt).toBeNull();
    expect(listArticles(ctx, { status: 'published' }).map((a) => a.slug)).toEqual([
      'how-do-i-get-a-refund',
    ]);
    expect(listArticles(ctx, { category: 'Orders' })).toHaveLength(2);
    expect(getArticle(ctx, 'rose-care').id).toBe(care.id);
    deleteArticle(ctx, care.id);
    expect(err(() => getArticle(ctx, care.id)).code).toBe('NOT_FOUND');
  });

  it('turns article text into safe HTML with headings and lists', () => {
    const ctx = makeCtx();
    const { refunds } = seed(ctx);
    const html = articleHtml(refunds);
    expect(html).toContain('<h2>Refunds</h2>');
    expect(html).toContain('<strong>30 days</strong>');
    expect(html).toContain('<ol><li>Reply to your receipt</li><li>Send the item back</li></ol>');
    expect(renderBody('### Small <b>\n\nText').html).toBe('<h3>Small &lt;b&gt;</h3>\n<p>Text</p>');
    expect(renderBody('## Title').text).toBe('Title');
  });
});

describe('searching', () => {
  it('finds the best article for a question, even with other word forms', () => {
    const ctx = makeCtx();
    const { refunds, delivery } = seed(ctx);
    const hits = searchArticles(ctx, 'refunds?');
    expect(hits.map((h) => h.article.id)).toEqual([refunds.id, delivery.id]);
    expect(hits[0]?.snippet).toContain('refund');
    // Every word must match first; if nothing does, any word will.
    expect(
      searchArticles(ctx, 'can I return my flowers for a refund').map((h) => h.article.id),
    ).toContain(refunds.id);
    expect(searchArticles(ctx, 'roses daily').map((h) => h.article.title)).toEqual([
      'Caring for roses',
    ]);
    expect(searchArticles(ctx, 'refund', { publishedOnly: true })).toEqual([]);
    setArticlePublished(ctx, refunds.id, true);
    expect(searchArticles(ctx, 'refund', { publishedOnly: true, limit: 1 })).toHaveLength(1);
    // Search syntax typed by people is just words.
    expect(searchArticles(ctx, '"refund" OR NEAR( AND *')).not.toEqual([]);
    expect(searchArticles(ctx, '   ')).toEqual([]);
    expect(searchArticles(ctx, 'zzzz')).toEqual([]);
    // Changes are searchable straight away; deleted articles disappear.
    updateArticle(ctx, delivery.id, { body: 'Tulips arrive tomorrow' });
    expect(searchArticles(ctx, 'tulips').map((h) => h.article.id)).toEqual([delivery.id]);
    deleteArticle(ctx, delivery.id);
    expect(searchArticles(ctx, 'tulips')).toEqual([]);
  });

  it('counts votes and views, and lists links for chat answers', () => {
    const ctx = makeCtx();
    const { refunds } = seed(ctx);
    recordArticleFeedback(ctx, refunds.slug, { helpful: true });
    recordArticleFeedback(ctx, refunds.slug, { helpful: false, views: 3 });
    recordArticleFeedback(ctx, 'unknown', { helpful: true });
    expect(getArticle(ctx, refunds.id)).toMatchObject({ helpfulYes: 1, helpfulNo: 1, views: 3 });
    const hits = searchArticles(ctx, 'refund', { limit: 1 });
    expect(articleLinks(ctx, hits)).toBe('How do I get a refund?');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    expect(articleLinks(ctx, hits)).toBe(
      'How do I get a refund?: https://relay.example/s/site_abcdefghijklmnop/help/how-do-i-get-a-refund',
    );
  });
});

describe('publishing the help centre', () => {
  it('sends only published articles, and explains refusals', async () => {
    const ctx = makeCtx();
    await expect(publishHelpCentre(ctx)).rejects.toThrow('not connected');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    const { refunds } = seed(ctx);
    setArticlePublished(ctx, refunds.id, true);
    let sent: { url: string; body: unknown } | null = null;
    let status = 200;
    const fakeFetch = ((url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(init.body as string) };
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'too big' } }), { status }),
      );
    }) as unknown as typeof fetch;
    expect(await publishHelpCentre(ctx, fakeFetch)).toEqual({ articles: 1 });
    expect(sent).toMatchObject({
      url: 'https://relay.example/v1/sites/site_abcdefghijklmnop/help',
      body: {
        title: 'Help help centre',
        articles: [{ slug: 'how-do-i-get-a-refund', category: 'Orders' }],
      },
    });
    status = 413;
    await expect(publishHelpCentre(ctx, fakeFetch)).rejects.toThrow(
      'did not take the help centre: too big',
    );
    const plain = (() =>
      Promise.resolve(new Response('nope', { status: 500 }))) as unknown as typeof fetch;
    await expect(publishHelpCentre(ctx, plain)).rejects.toThrow(
      'did not take the help centre: 500',
    );
  });
});
