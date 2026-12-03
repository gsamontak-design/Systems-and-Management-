import { describe, expect, it } from 'vitest';
import { isSamError, type SamError } from '../src/errors.js';
import { createForm, setFormArchived } from '../src/forms/forms.js';
import {
  createLandingPage,
  deleteLandingPage,
  getLandingPage,
  landingPageStats,
  landingPageUrl,
  listLandingPages,
  publishLandingPages,
  recordPageView,
  renderLandingPage,
  setLandingPagePublished,
  updateLandingPage,
} from '../src/forms/pages.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  createForm(ctx, {
    id: 'join',
    name: 'Join',
    fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
  });
  return ctx;
}

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

describe('landing pages', () => {
  it('builds a page from blocks, all of it escaped', () => {
    const ctx = setup();
    const page = createLandingPage(ctx, {
      title: 'Wedding flowers',
      blocks: [
        { type: 'heading', text: 'Your <day>' },
        { type: 'heading', text: 'Why us', size: 'medium' },
        { type: 'text', text: 'We are **local**. [See more](https://bloom.example)' },
        { type: 'image', url: 'https://img.example/a.jpg', alt: 'A "bouquet"' },
        { type: 'button', label: 'Call us', url: 'https://bloom.example/call' },
        { type: 'list', items: ['Roses', '<Lilies>'] },
        { type: 'form', formId: 'join' },
        { type: 'booking', slug: 'intro-call' },
        { type: 'booking', slug: 'tour', label: 'See the shop' },
        { type: 'divider' },
      ],
    });
    expect(page).toMatchObject({ slug: 'wedding-flowers', accent: '#1d4ed8', published: false });
    const html = renderLandingPage(ctx, page, 'https://relay.example/s/abc/');
    expect(html).toContain('<h1>Your &lt;day&gt;</h1>');
    expect(html).toContain('<h2>Why us</h2>');
    expect(html).toContain('<strong>local</strong>');
    expect(html).toContain('<img src="https://img.example/a.jpg" alt="A &quot;bouquet&quot;"');
    expect(html).toContain('<a class="b" href="https://bloom.example/call">Call us</a>');
    expect(html).toContain('<li>&lt;Lilies&gt;</li>');
    expect(html).toContain('action="https://relay.example/s/abc/f/join"');
    expect(html).toContain(
      '<input type="hidden" name="_page" value="wedding-flowers"><!--sam:utm-->',
    );
    expect(html).toContain('href="https://relay.example/s/abc/book/intro-call">Book a time</a>');
    expect(html).toContain('>See the shop</a>');
    expect(html).toContain('<hr>');
  });

  it('refuses unsafe links, missing forms and taken addresses', () => {
    const ctx = setup();
    expect(
      err(() =>
        createLandingPage(ctx, {
          title: 'X',
          blocks: [{ type: 'button', label: 'Go', url: 'javascript:alert(1)' }],
        }),
      ).code,
    ).toBe('VALIDATION');
    expect(
      err(() =>
        createLandingPage(ctx, {
          title: 'X',
          blocks: [{ type: 'image', url: 'http://plain.example/a.png', alt: '' }],
        }),
      ).code,
    ).toBe('VALIDATION');
    expect(
      err(() => createLandingPage(ctx, { title: 'X', blocks: [{ type: 'form', formId: 'nope' }] }))
        .code,
    ).toBe('NOT_FOUND');
    expect(err(() => createLandingPage(ctx, { title: 'X', blocks: [] })).code).toBe('VALIDATION');
    expect(
      err(() =>
        createLandingPage(ctx, { title: 'X', accent: 'red', blocks: [{ type: 'divider' }] }),
      ).message,
    ).toContain('#0f766e');
    const a = createLandingPage(ctx, { title: 'Offer', blocks: [{ type: 'divider' }] });
    const b = createLandingPage(ctx, { title: 'Offer!', blocks: [{ type: 'divider' }] });
    expect(b.slug).toBe('offer-2');
    expect(createLandingPage(ctx, { title: '!!!', blocks: [{ type: 'divider' }] }).slug).toBe(
      'page',
    );
    expect(
      err(() =>
        createLandingPage(ctx, { title: 'Y', slug: 'offer', blocks: [{ type: 'divider' }] }),
      ).message,
    ).toBe('A page already uses the address "offer"');
    expect(err(() => updateLandingPage(ctx, b.id, { slug: a.slug })).code).toBe('CONFLICT');
    setFormArchived(ctx, 'join', true);
    expect(
      err(() => updateLandingPage(ctx, a.id, { blocks: [{ type: 'form', formId: 'join' }] }))
        .message,
    ).toBe('The form "Join" is switched off');
    expect(err(() => getLandingPage(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('changes, publishes, lists and deletes pages', () => {
    const ctx = setup();
    const page = createLandingPage(ctx, {
      title: 'Offer',
      description: 'Ten percent off',
      blocks: [{ type: 'divider' }],
    });
    const changed = updateLandingPage(ctx, page.id, {
      title: 'Better offer',
      slug: 'better',
      accent: '#0f766e',
      description: null,
    });
    expect(changed).toMatchObject({
      title: 'Better offer',
      slug: 'better',
      accent: '#0f766e',
      description: null,
    });
    expect(getLandingPage(ctx, 'better').id).toBe(page.id);
    expect(updateLandingPage(ctx, page.id, { title: 'Same address' }).slug).toBe('better');
    const live = setLandingPagePublished(ctx, page.id, true);
    expect(live.published).toBe(true);
    expect(live.publishedAt).not.toBeNull();
    createLandingPage(ctx, { title: 'Another', blocks: [{ type: 'divider' }] });
    expect(listLandingPages(ctx).map((p) => p.title)).toEqual(['Another', 'Same address']);
    expect(listLandingPages(ctx, { published: true }).map((p) => p.slug)).toEqual(['better']);
    expect(listLandingPages(ctx, { published: false })).toHaveLength(1);
    expect(setLandingPagePublished(ctx, page.id, false).publishedAt).toBeNull();
    expect(landingPageUrl(ctx, page)).toBeNull();
    deleteLandingPage(ctx, page.id);
    expect(listLandingPages(ctx)).toHaveLength(1);
  });

  it('counts visits by day and campaign', () => {
    const ctx = setup();
    const page = createLandingPage(ctx, { title: 'Offer', blocks: [{ type: 'divider' }] });
    const day1 = new Date('2026-12-01T10:00:00Z');
    const day2 = new Date('2026-12-02T10:00:00Z');
    recordPageView(ctx, { slug: 'offer', source: 'Google', medium: 'cpc', campaign: 'x' }, day1);
    recordPageView(ctx, { slug: 'offer', source: 'google', medium: 'cpc', campaign: 'x' }, day1);
    recordPageView(ctx, { slug: 'offer', source: null }, day2);
    expect(
      err(() => {
        recordPageView(ctx, { slug: '../x' }, day1);
      }).code,
    ).toBe('VALIDATION');
    expect(
      err(() => {
        recordPageView(ctx, { slug: 5 }, day1);
      }).code,
    ).toBe('VALIDATION');
    expect(landingPageStats(ctx, page.id)).toMatchObject({
      views: 3,
      signUps: 0,
      bySource: [
        { source: 'google', views: 2 },
        { source: '(direct)', views: 1 },
      ],
    });
    expect(landingPageStats(ctx, 'offer', { from: '2026-12-02', to: '2026-12-02' }).views).toBe(1);
    expect(landingPageStats(ctx, 'offer', { from: '2027-01-01' })).toMatchObject({
      views: 0,
      conversion: 0,
    });
  });

  it('needs the relay to publish, and says when the relay refuses', async () => {
    const ctx = setup();
    await expect(publishLandingPages(ctx)).rejects.toThrow('not connected');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'abcdefghijklmnop',
      pullKey: 'k'.repeat(43),
    });
    const refuse = (() =>
      Promise.resolve(
        new Response('{"error":{"message":"Too big"}}', { status: 413 }),
      )) as typeof fetch;
    await expect(publishLandingPages(ctx, refuse)).rejects.toThrow(
      'The relay did not take the pages: Too big',
    );
    const broken = (() => Promise.resolve(new Response('oops', { status: 500 }))) as typeof fetch;
    await expect(publishLandingPages(ctx, broken)).rejects.toThrow('500');
  });
});
