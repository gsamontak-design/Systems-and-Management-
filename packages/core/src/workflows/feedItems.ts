import { z } from 'zod';
import { decodeEntities, htmlToText } from './pageText.js';

/** Starts for everyone in a list whenever an RSS or Atom feed has a new item (see feeds.ts). */
export const feedTrigger = z
  .object({
    type: z.literal('feed'),
    url: z.url({ protocol: /^https?$/, error: 'must be a web address' }).max(2000),
    /** The list whose people each new item starts. */
    segmentId: z.string().min(1),
  })
  .strict();
export type FeedTrigger = z.infer<typeof feedTrigger>;

/** What an automation gets of a feed's item, all plain text: {{trigger.title}} and so on. */
export interface FeedItem {
  title: string;
  link: string;
  summary: string;
  /** Like 2026-12-21T09:00:00.000Z, or empty. */
  date: string;
}

const MAX_ITEMS = 500;
const MAX_HTML = 20_000;

/**
 * Feeds are untrusted, so this is not a full XML reader: it only finds the few elements it
 * needs by name, going through the text once. Entities a feed defines itself are never
 * expanded, and nothing is ever loaded from it.
 */
function* elements(xml: string, name: string): Generator<string> {
  const open = `<${name}`;
  for (let at = xml.indexOf(open); at !== -1; at = xml.indexOf(open, at + 1)) {
    if (!/[\s/>]/.test(xml.charAt(at + open.length))) continue;
    const start = xml.indexOf('>', at);
    if (start === -1) return;
    if (xml.charAt(start - 1) === '/') {
      at = start;
      continue;
    }
    const end = xml.indexOf(`</${name}`, start);
    if (end === -1) return;
    yield xml.slice(start + 1, end);
    at = end;
  }
}

/** The first of these elements that has something in it. */
function first(xml: string, names: string[]): string {
  for (const name of names) {
    for (const inside of elements(xml, name)) {
      if (inside.trim() !== '') return inside.trim();
      break;
    }
  }
  return '';
}

/** Writes <![CDATA[...]]> as ordinary escaped text and drops comments. */
function plainXml(xml: string): string {
  const special = /<!\[CDATA\[|<!--/g;
  let out = '';
  let at = 0;
  for (let m = special.exec(xml); m !== null; m = special.exec(xml)) {
    out += xml.slice(at, m.index);
    const cdata = m[0] !== '<!--';
    const end = xml.indexOf(cdata ? ']]>' : '-->', m.index);
    if (end === -1) return out;
    if (cdata) {
      out += xml
        .slice(m.index + 9, end)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
    }
    at = end + 3;
    special.lastIndex = at;
  }
  return out + xml.slice(at);
}

const words = (xml: string, max: number) =>
  htmlToText(decodeEntities(xml.slice(0, MAX_HTML))).slice(0, max);

function webLink(text: string, base: string): string {
  if (text === '') return '';
  try {
    const url = new URL(decodeEntities(text), base);
    return /^https?:$/.test(url.protocol) ? url.href.slice(0, 2000) : '';
  } catch {
    return '';
  }
}

/** Atom keeps its link in an attribute: the item's own page, not its comments or files. */
function atomLink(xml: string): string {
  for (const [tag] of xml.matchAll(/<link\s[^<>]*>/g)) {
    const attribute = (name: string) =>
      new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)?.slice(1).join('') ?? '';
    if (['', 'alternate'].includes(attribute('rel')) && attribute('href') !== '') {
      return attribute('href');
    }
  }
  return '';
}

function isoDate(text: string): string {
  const d = new Date(text);
  return text === '' || Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/**
 * The items of an RSS or Atom feed, as written (usually newest first), each with a key that
 * stays the same between checks. Throws when the text is not a feed.
 */
export function parseFeed(text: string, address: string): { key: string; item: FeedItem }[] {
  const xml = plainXml(text);
  const kind = /<(rss|feed|rdf:RDF)[\s>]/.exec(xml.slice(0, 20_000))?.[1];
  if (kind === undefined) throw new Error('That address is not an RSS or Atom feed');
  const out: { key: string; item: FeedItem }[] = [];
  for (const inside of elements(xml, kind === 'feed' ? 'entry' : 'item')) {
    const id = decodeEntities(first(inside, ['guid', 'id']));
    const item: FeedItem = {
      title: words(first(inside, ['title']), 300).replaceAll('\n', ' '),
      link:
        webLink(kind === 'feed' ? atomLink(inside) : first(inside, ['link']), address) ||
        (/^https?:/.test(id) ? webLink(id, address) : ''),
      summary: words(first(inside, ['description', 'summary', 'content:encoded', 'content']), 3000),
      date: isoDate(first(inside, ['pubDate', 'published', 'updated', 'dc:date'])),
    };
    const key = id || item.link || item.title;
    if (key !== '') out.push({ key, item });
    if (out.length === MAX_ITEMS) break;
  }
  return out;
}
