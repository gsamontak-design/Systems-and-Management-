import type { Ctx } from '../crm/context.js';
import { richBlockText } from '../forms/pageBlocks.js';
import { getLandingPage, type LandingPage } from '../forms/pages.js';

/**
 * An SEO check for a landing page (like HubSpot's on-page SEO recommendations): the
 * things search engines and link previews look at, each with what to change. It checks
 * the page as saved in SAM and never fetches anything from the internet.
 */
export interface SeoCheck {
  key: string;
  ok: boolean;
  says: string;
}

export interface SeoReport {
  /** 0 to 100: the share of checks that pass. */
  score: number;
  checks: SeoCheck[];
}

const words = (s: string) => s.split(/[^\p{L}\p{N}']+/u).filter((w) => w !== '');

/** Words that tell what the page is about (four letters or more), lower case. */
const keyWords = (s: string) =>
  new Set(
    words(s)
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 4),
  );

const VAGUE = /^(click here|here|read more|more|link|go|submit)$/i;

export function seoCheckPage(
  page: Pick<LandingPage, 'title' | 'description' | 'slug' | 'blocks'>,
): SeoReport {
  const checks: SeoCheck[] = [];
  const add = (key: string, ok: boolean, good: string, fix: string) => {
    checks.push({ key, ok, says: ok ? good : fix });
  };

  const t = page.title.length;
  add(
    'title',
    t >= 10 && t <= 60,
    `The title is ${t} characters, a good length.`,
    t < 10
      ? `The title is only ${t} characters. Say what the page offers in 10 to 60.`
      : `The title is ${t} characters. Search engines cut it after about 60.`,
  );

  const d = page.description?.length ?? 0;
  add(
    'description',
    d >= 50 && d <= 160,
    `The description is ${d} characters, a good length.`,
    d === 0
      ? 'Add a description (50 to 160 characters). Search results and shared links show it.'
      : d < 50
        ? `The description is only ${d} characters. Use 50 to 160.`
        : `The description is ${d} characters. Search results cut it after about 160.`,
  );

  const mains = page.blocks.filter((b) => b.type === 'heading' && b.size !== 'medium');
  add(
    'heading',
    mains.length === 1,
    'The page has one main heading.',
    mains.length === 0
      ? 'Add a large heading at the top. It tells search engines what the page is about.'
      : `The page has ${mains.length} large headings. Keep one, and make the others medium.`,
  );

  const first = mains[0];
  const shared =
    first?.type === 'heading'
      ? [...keyWords(page.title)].some((w) => keyWords(first.text).has(w))
      : false;
  add(
    'match',
    shared,
    'The main heading and the title share their key words.',
    'Use the same key words in the title and the main heading.',
  );

  const text = page.blocks
    .map((b) =>
      b.type === 'heading' || b.type === 'text'
        ? b.text
        : b.type === 'list'
          ? b.items.join(' ')
          : b.type === 'video' ||
              b.type === 'columns' ||
              b.type === 'reviews' ||
              b.type === 'map' ||
              b.type === 'prices'
            ? richBlockText(b)
            : '',
    )
    .join(' ');
  const n = words(text).length;
  add(
    'words',
    n >= 150,
    `The page has ${n} words.`,
    `The page has ${n} words. Pages with at least 150 words are easier for search engines to understand.`,
  );

  const noAlt = page.blocks.filter((b) => b.type === 'image' && b.alt.trim() === '').length;
  add(
    'alt',
    noAlt === 0,
    'Every picture describes itself (alt text).',
    `${noAlt} picture${noAlt === 1 ? ' has' : 's have'} no description. Describe each one for search engines and screen readers.`,
  );

  const vague = page.blocks.filter((b) => b.type === 'button' && VAGUE.test(b.label.trim()));
  add(
    'buttons',
    vague.length === 0,
    'Buttons say where they lead.',
    'A button only says something like "Click here". Name the next step, such as "See prices".',
  );

  const parts = page.slug.split('-').length;
  add(
    'address',
    page.slug.length <= 60 && parts <= 6,
    'The page address is short.',
    'Shorten the page address to a few words.',
  );

  const acts = page.blocks.some(
    (b) => b.type === 'form' || b.type === 'booking' || b.type === 'button',
  );
  add(
    'action',
    acts,
    'Visitors have something to do: a form, a booking or a button.',
    'Add a form, booking or button so visitors can take the next step.',
  );

  const passed = checks.filter((c) => c.ok).length;
  return { score: Math.round((passed / checks.length) * 100), checks };
}

export function seoCheck(ctx: Ctx, idOrSlug: string): SeoReport {
  return seoCheckPage(getLandingPage(ctx, idOrSlug));
}
