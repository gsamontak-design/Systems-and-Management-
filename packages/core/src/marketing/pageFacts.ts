import { decodeEntities, htmlToText, pageTitle } from '../workflows/pageText.js';

/** What a search engine reads from one page. The page is untrusted: only facts and text come out. */
export interface PageFacts {
  title: string;
  description: string;
  /** Asks search engines to leave it out. */
  hidden: boolean;
  headings: string[];
  questions: number;
  words: number;
  imagesWithoutText: number;
  fitsPhones: boolean;
  /** Kinds of "structured data" (JSON-LD), such as LocalBusiness. */
  kinds: string[];
  text: string;
  /** Same-page parts and rel="nofollow" links are left out. */
  links: string[];
}

function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return m === null ? null : decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
}

function kindsIn(value: unknown, out: Set<string>, depth = 0): void {
  if (typeof value !== 'object' || value === null || depth > 6) return;
  if (Array.isArray(value)) {
    for (const v of value.slice(0, 200)) kindsIn(v, out, depth + 1);
    return;
  }
  const o = value as Record<string, unknown>;
  for (const t of Array.isArray(o['@type']) ? (o['@type'] as unknown[]) : [o['@type']]) {
    if (typeof t === 'string' && /^\w{1,60}$/.test(t)) out.add(t);
  }
  for (const v of Object.values(o)) kindsIn(v, out, depth + 1);
}

export function pageFacts(page: string): PageFacts {
  const kinds = new Set<string>();
  // Each of these runs to the end when nothing closes it, so an odd page can't make it slow.
  const data = /<script\b[^<>]*application\/ld\+json[^<>]*>([\s\S]*?)(?:<\/script|$)/gi;
  for (const [, json] of page.matchAll(data)) {
    try {
      kindsIn(JSON.parse(json ?? ''), kinds);
    } catch {
      // Broken data tells search engines nothing either.
    }
  }
  const html = page
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|template)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  const tags = (name: string) => html.match(new RegExp(`<${name}\\b[^<>]*>`, 'gi')) ?? [];
  const meta = (name: string) =>
    tags('meta')
      .filter((t) => attribute(t, 'name')?.toLowerCase() === name)
      .map((t) => attribute(t, 'content') ?? '');
  const titles = [...html.matchAll(/<h([1-3])\b[^<>]*>([\s\S]*?)(?:<\/h\1|$)/gi)].map((m) => ({
    main: m[1] === '1',
    text: htmlToText(m[2] ?? '')
      .replaceAll('\n', ' ')
      .slice(0, 300),
  }));
  const text = htmlToText(html);
  return {
    title: pageTitle(html.slice(0, 100_000)).slice(0, 300),
    description: (meta('description')[0] ?? '').slice(0, 1000),
    hidden: meta('robots').some((r) => /\b(noindex|none)\b/i.test(r)),
    headings: titles.filter((t) => t.main).map((t) => t.text),
    questions: titles.filter((t) => /[?？]$/.test(t.text)).length,
    words: text.split(/[^\p{L}\p{N}']+/u).filter((w) => w !== '').length,
    // An empty alt is right for a picture that is only decoration, so only a missing one counts.
    imagesWithoutText: tags('img').filter((t) => !/\salt(\s|=|>|\/)/i.test(t)).length,
    fitsPhones: meta('viewport').length > 0,
    kinds: [...kinds],
    text,
    links: tags('a')
      .filter((t) => !/\bnofollow\b/i.test(attribute(t, 'rel') ?? ''))
      .flatMap((t) => attribute(t, 'href') ?? [])
      .filter((h) => h !== '' && !h.startsWith('#')),
  };
}
