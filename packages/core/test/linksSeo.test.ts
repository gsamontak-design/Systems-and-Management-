import { describe, expect, it } from 'vitest';
import { createForm, submitForm } from '../src/forms/forms.js';
import { createLandingPage, recordPageView } from '../src/forms/pages.js';
import {
  buildTrackingUrl,
  cleanTag,
  createTrackingLink,
  deleteTrackingLink,
  getTrackingLink,
  listTrackingLinks,
} from '../src/marketing/links.js';
import { seoCheck, seoCheckPage } from '../src/marketing/seo.js';
import { makeCtx } from './helpers.js';

describe('tracking links', () => {
  it('adds utm tags, replacing old ones and keeping the rest of the address', () => {
    expect(cleanTag('  Spring Sale 2027! ')).toBe('spring-sale-2027');
    expect(
      buildTrackingUrl({
        url: 'https://bloom.example/offer?x=1&utm_source=old&UTM_TERM=t#top',
        source: 'Facebook',
        medium: 'social',
        campaign: 'Spring Sale',
        content: 'Top button',
      }),
    ).toBe(
      'https://bloom.example/offer?x=1&utm_source=facebook&utm_medium=social&utm_campaign=spring-sale&utm_content=top-button#top',
    );
    expect(() =>
      buildTrackingUrl({ url: 'ftp://x.example', source: 'a', medium: 'b', campaign: 'c' }),
    ).toThrow();
    expect(() =>
      buildTrackingUrl({ url: 'https://x.example', source: '!!', medium: 'b', campaign: 'c' }),
    ).toThrow('Source needs a letter or number');
  });

  it('saves links and counts the visits and sign-ups they bring', () => {
    const ctx = makeCtx();
    const link = createTrackingLink(ctx, {
      url: 'https://bloom.example/p/offer',
      source: 'Instagram',
      medium: 'social',
      campaign: 'spring',
    });
    expect(link).toMatchObject({
      name: 'spring · instagram',
      content: null,
      visits: 0,
      signUps: 0,
      link: 'https://bloom.example/p/offer?utm_source=instagram&utm_medium=social&utm_campaign=spring',
    });
    const named = createTrackingLink(ctx, {
      name: 'Flyer',
      url: 'https://bloom.example/p/offer',
      source: 'flyer',
      medium: 'print',
      campaign: 'spring',
      content: '',
    });
    expect(named.content).toBeNull();

    const at = new Date('2026-12-01T10:00:00Z');
    recordPageView(
      ctx,
      { slug: 'offer', source: 'instagram', medium: 'social', campaign: 'spring' },
      at,
    );
    recordPageView(
      ctx,
      { slug: 'other', source: 'Instagram', medium: 'social', campaign: 'spring' },
      at,
    );
    recordPageView(
      ctx,
      { slug: 'offer', source: 'instagram', medium: 'email', campaign: 'spring' },
      at,
    );
    createForm(ctx, {
      id: 'join',
      name: 'Join',
      fields: [{ key: 'email', label: 'Email', type: 'email', saveTo: 'email', required: true }],
    });
    submitForm(
      ctx,
      'join',
      {
        email: 'ann@mail.example',
        _utm_source: 'instagram',
        _utm_medium: 'social',
        _utm_campaign: 'spring',
      },
      { key: 'k1', at },
    );
    submitForm(ctx, 'join', { email: 'bo@mail.example' }, { key: 'k2', at });

    expect(getTrackingLink(ctx, link.id)).toMatchObject({ visits: 2, signUps: 1 });
    expect(listTrackingLinks(ctx).map((l) => [l.name, l.visits])).toEqual([
      ['Flyer', 0],
      ['spring · instagram', 2],
    ]);
    deleteTrackingLink(ctx, link.id);
    expect(() => {
      deleteTrackingLink(ctx, link.id);
    }).toThrow('not found');
    expect(() => getTrackingLink(ctx, link.id)).toThrow('not found');
  });
});

describe('SEO check', () => {
  it('passes a well made page', () => {
    const ctx = makeCtx();
    createLandingPage(ctx, {
      title: 'Wedding flowers in Leeds',
      description: 'Bouquets, buttonholes and table flowers for your wedding day, made to order.',
      blocks: [
        { type: 'heading', text: 'Wedding flowers made for your day' },
        { type: 'text', text: 'word '.repeat(150) },
        { type: 'image', url: 'https://bloom.example/a.jpg', alt: 'A bouquet' },
        { type: 'button', label: 'See prices', url: 'https://bloom.example/prices' },
      ],
    });
    const r = seoCheck(ctx, 'wedding-flowers-in-leeds');
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.score).toBe(100);
  });

  it('says what to fix', () => {
    const r = seoCheckPage({
      title: 'Hi',
      description: null,
      slug: 'a-very-long-address-with-far-too-many-words-in-it',
      blocks: [
        { type: 'heading', text: 'One', size: 'large' },
        { type: 'heading', text: 'Two' },
        { type: 'image', url: 'https://x.example/a.jpg', alt: ' ' },
        { type: 'image', url: 'https://x.example/b.jpg', alt: '' },
        { type: 'button', label: 'Click here', url: 'https://x.example' },
      ],
    });
    const says = Object.fromEntries(r.checks.map((c) => [c.key, c.ok ? 'ok' : c.says]));
    expect(says).toMatchObject({
      title: 'The title is only 2 characters. Say what the page offers in 10 to 60.',
      description: expect.stringContaining('Add a description') as string,
      heading: 'The page has 2 large headings. Keep one, and make the others medium.',
      match: expect.stringContaining('same key words') as string,
      words: expect.stringContaining('The page has 2 words') as string,
      alt: expect.stringContaining('2 pictures have no description') as string,
      buttons: expect.stringContaining('Click here') as string,
      address: 'Shorten the page address to a few words.',
      action: 'ok',
    });
    expect(r.score).toBe(11);

    const other = seoCheckPage({
      title: 'x'.repeat(70),
      description: 'Too short',
      slug: 'ok',
      blocks: [
        { type: 'heading', text: 'Small', size: 'medium' },
        { type: 'image', url: 'https://x.example/a.jpg', alt: '' },
      ],
    });
    const msg = Object.fromEntries(other.checks.map((c) => [c.key, c.says]));
    expect(msg.title).toContain('cut it after about 60');
    expect(msg.description).toContain('only 9 characters');
    expect(msg.heading).toContain('Add a large heading');
    expect(msg.alt).toContain('1 picture has no description');
    expect(msg.action).toContain('Add a form');
    expect(
      seoCheckPage({
        title: 'Long enough title',
        description: 'd'.repeat(200),
        slug: 'x',
        blocks: [],
      }).checks.find((c) => c.key === 'description')?.says,
    ).toContain('after about 160');
  });
});
