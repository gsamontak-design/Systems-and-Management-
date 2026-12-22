import { describe, expect, it } from 'vitest';
import {
  createForm,
  createLandingPage,
  createProduct,
  listLandingPages,
  pageFromWords,
  renderLandingPage,
  setAiStopped,
  type AiMessage,
  type ChatModel,
  type LandingPageInput,
} from '../src/index.js';
import { seoCheckPage } from '../src/marketing/seo.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx } from './helpers.js';

const BLOCKS: LandingPageInput['blocks'] = [
  { type: 'video', url: 'https://www.youtube.com/watch?v=x"y', title: 'Our <shop>' },
  { type: 'video', url: 'https://player.vimeo.com/1', title: 'V' },
  { type: 'video', url: 'https://films.example/1', title: 'V' },
  {
    type: 'columns',
    columns: [{ title: 'One', text: '**Bold** words' }, { text: '<script>x</script>' }],
  },
  {
    type: 'reviews',
    items: [
      { text: 'Lovely & kind', name: 'Ann', stars: 4 },
      { text: 'Good', name: 'Bo' },
    ],
  },
  { type: 'map', address: '1 Market St, Leeds & York' },
  {
    type: 'prices',
    items: [
      { name: 'Posy', price: '£25', note: 'With card' },
      { name: 'B', price: '£9' },
    ],
  },
];

describe('272: more page blocks', () => {
  it('shows them as safe HTML that loads nothing before a click', () => {
    const ctx = makeCtx();
    const page = createLandingPage(ctx, { title: 'T', blocks: BLOCKS });
    const html = renderLandingPage(ctx, page, 'https://r.example/s/x');
    expect(html).not.toMatch(/<(iframe|img|script|video|link|embed|object)\b|url\(|target=/i);
    expect(html).toContain('Our &lt;shop&gt;');
    expect(html).toContain('watch?v=x&quot;y');
    for (const site of ['YouTube', 'Vimeo', 'films.example']) {
      expect(html).toContain(`Watch on ${site}`);
    }
    expect(html).toContain('<strong>Bold</strong>');
    expect(html).toContain('aria-label="4 out of 5 stars">★★★★☆');
    expect(html).toContain('query=1%20Market%20St%2C%20Leeds%20%26%20York');
    expect(html).toContain('With card');
    const said = seoCheckPage(page).checks.find((c) => c.key === 'words')?.says ?? '';
    expect(Number(/(\d+) words/.exec(said)?.[1])).toBeGreaterThan(15);
  });

  it('refuses blocks that make no sense', () => {
    const ctx = makeCtx();
    for (const bad of [
      { type: 'video', url: 'http://films.example', title: 'V' },
      { type: 'video', url: 'javascript:alert(1)', title: 'V' },
      { type: 'columns', columns: [{ text: 'only one' }] },
      { type: 'reviews', items: [{ text: 'x', name: 'A', stars: 6 }] },
      { type: 'reviews', items: [{ text: 'x', name: '' }] },
      { type: 'map', address: ' ' },
      { type: 'prices', items: [] },
    ]) {
      expect(() => createLandingPage(ctx, { title: 'T', blocks: [bad as never] })).toThrow();
    }
  });
});

function fake(...answers: unknown[]) {
  const seen: string[] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages: readonly AiMessage[]) => {
      seen.push(messages.map((m) => m.content).join('\n'));
      const a = answers[Math.min(seen.length, answers.length) - 1];
      return Promise.resolve({ content: typeof a === 'string' ? a : JSON.stringify(a) } as never);
    },
  };
  return { model, seen };
}
const words = (more: Record<string, unknown> = {}) => ({
  title: 'Wedding flowers',
  description: 'Flowers for your day',
  intro: 'We make [bouquets](https://evil.example/x).',
  parts: [
    { heading: 'Fresh', text: 'Cut that morning.' },
    { heading: 'Yours', text: 'Made with you.' },
  ],
  points: ['Kind', ''],
  products: ['bridal posy', 'Not ours'],
  ...more,
});

describe('271: a page from a sentence', () => {
  it('saves a draft, with prices from the products and no links from the AI', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    createProduct(ctx, { name: 'Bridal posy', unitPrice: 85, currency: 'GBP' });
    createForm(ctx, {
      id: 'ask',
      name: 'Ask us',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
    const { model, seen } = fake(words());
    const { page, warnings } = await pageFromWords(ctx, model, {
      wish: 'A page for wedding flowers, card 4111 1111 1111 1111',
      formId: 'ask',
    });
    expect(seen[0]).not.toContain('4111');
    expect(page.published).toBe(false);
    expect(page.blocks.map((b) => b.type)).toEqual([
      'heading',
      'text',
      'columns',
      'list',
      'prices',
      'form',
    ]);
    expect(page.blocks[1]).toMatchObject({ text: 'We make bouquets.' });
    expect(page.blocks[4]).toEqual({
      type: 'prices',
      items: [{ name: 'Bridal posy', price: '£85.00' }],
    });
    expect(warnings).toEqual([]);
  });

  it('says what the AI made up, and copes with short answers', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const short = words({
      description: '',
      intro: 'Now only £15!',
      parts: [{ heading: 'Fresh', text: 'Daily.' }],
      points: [],
      products: 'none',
    });
    const r = await pageFromWords(ctx, fake(short).model, { wish: 'Wedding flowers' });
    expect(r.warnings.join()).toContain('Check before you publish');
    expect(r.page.blocks.map((b) => b.type)).toEqual(['heading', 'text', 'heading', 'text']);
    expect(r.page.description).toBeNull();
  });

  it('makes nothing from an unclear answer, or while the AI is off', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const wish = 'Wedding flowers';
    await expect(pageFromWords(ctx, fake('no').model, { wish })).rejects.toThrow(/unclear/);
    setAiStopped(ctx, true);
    const { model, seen } = fake(words());
    await expect(pageFromWords(ctx, model, { wish })).rejects.toThrow();
    expect(seen).toEqual([]);
    expect(listLandingPages(ctx)).toEqual([]);
  });
});
