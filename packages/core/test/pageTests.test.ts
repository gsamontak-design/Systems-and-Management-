import { describe, expect, it } from 'vitest';
import { createForm, submitForm } from '../src/forms/forms.js';
import {
  createLandingPage,
  deleteLandingPage,
  getLandingPage,
  recordPageView,
} from '../src/forms/pages.js';
import {
  endPageTest,
  listPageTests,
  pageTestVerdict,
  startPageTest,
} from '../src/forms/pageTests.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  createForm(ctx, {
    id: 'join',
    name: 'Join',
    fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
  });
  const page = createLandingPage(ctx, {
    title: 'Spring',
    blocks: [
      { type: 'heading', text: 'A' },
      { type: 'form', formId: 'join' },
    ],
  });
  return { ctx, page };
}
const B = { title: 'Spring now', blocks: [{ type: 'heading' as const, text: 'B' }] };

describe('page tests', () => {
  it('only names a winner when there is enough to go on', () => {
    const v = (a: [number, number], b: [number, number]) =>
      pageTestVerdict({ views: a[0], signUps: a[1] }, { views: b[0], signUps: b[1] });
    expect(v([99, 50], [500, 10])).toBe('too_little');
    expect(v([500, 4], [500, 5])).toBe('too_little');
    expect(v([500, 25], [500, 27])).toBe('even');
    expect(v([500, 25], [500, 60])).toBe('b');
    expect(v([500, 60], [500, 25])).toBe('a');
    expect(v([100, 150], [100, 150])).toBe('even');
  });

  it('counts visits and sign-ups per version', () => {
    const { ctx, page } = setup();
    expect(listPageTests(ctx, page.id)).toEqual([]);
    const t = startPageTest(ctx, page.id, B);
    expect(t).toMatchObject({ title: 'Spring now', verdict: 'too_little', endedAt: null });
    expect(() => startPageTest(ctx, page.id, B)).toThrow('already has a test');
    const see = (version: unknown, test: unknown = t.id) => {
      recordPageView(ctx, { slug: page.slug, test, version }, ctx.now());
    };
    for (const v of ['a', 'b', 'b', 'c']) see(v);
    see('b', 'other');
    const form = (key: string, _variant: string) =>
      submitForm(ctx, 'join', { email: `${key}@m.example`, _page: page.slug, _variant }, { key });
    form('one', `${t.id}:b`);
    form('two', `${t.id}:c`);
    expect(listPageTests(ctx, page.id)[0]).toMatchObject({
      a: { views: 1, signUps: 0, rate: 0 },
      b: { views: 2, signUps: 1, rate: 0.5 },
    });
  });

  it('keeps the chosen version and ends the test', () => {
    const { ctx, page } = setup();
    expect(() => endPageTest(ctx, page.id, 'a')).toThrow('no running test');
    startPageTest(ctx, page.id, B);
    expect(endPageTest(ctx, page.id, 'a')).toMatchObject({ title: 'Spring', blocks: page.blocks });
    startPageTest(ctx, page.id, B);
    expect(endPageTest(ctx, page.id, 'b')).toMatchObject({ ...B, slug: page.slug });
    expect(listPageTests(ctx, page.id).map((t) => t.kept)).toEqual(['b', 'a']);
    expect(getLandingPage(ctx, page.id).title).toBe('Spring now');
    deleteLandingPage(ctx, page.id);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM page_tests').get()).toEqual({ n: 0 });
  });
});
