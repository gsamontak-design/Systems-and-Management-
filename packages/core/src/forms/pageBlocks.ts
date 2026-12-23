import { z } from 'zod';
import { escapeHtml, renderBody } from '../channels/templates.js';

/**
 * The richer blocks of a landing page: a video, columns, reviews, a map and prices. Nothing in
 * them comes from another company before the visitor clicks: a video and a map are links that
 * say where they lead. Styled in place, so a relay from before these blocks shows them too.
 */
const line = (max: number) => z.string().trim().min(1).max(max);

export const RICH_BLOCKS = [
  z
    .object({
      type: z.literal('video'),
      url: z.url({ protocol: /^https$/ }).max(2000),
      title: line(200),
    })
    .strict(),
  z
    .object({
      type: z.literal('columns'),
      /** The text takes the same signs as a text block. */
      columns: z
        .array(
          z.object({ title: z.string().trim().max(100).optional(), text: line(3000) }).strict(),
        )
        .min(2)
        .max(3),
    })
    .strict(),
  z
    .object({
      type: z.literal('reviews'),
      /** What real customers said, typed in by the business. */
      items: z
        .array(
          z
            .object({
              text: line(1000),
              name: line(100),
              stars: z.number().int().min(1).max(5).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  z.object({ type: z.literal('map'), address: line(300) }).strict(),
  z
    .object({
      type: z.literal('prices'),
      items: z
        .array(
          z
            .object({
              name: line(100),
              /** As the visitor reads it, e.g. "£25" or "from £40 an hour". */
              price: line(60),
              note: z.string().trim().max(300).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(20),
    })
    .strict(),
] as const;
export type RichBlock = z.infer<(typeof RICH_BLOCKS)[number]>;

/** The page somebody watches the video on, without the parts that follow them around. */
export function videoSite(url: string): string {
  const host = new URL(url).hostname.replace(/^(www|m)\./, '');
  if (host === 'youtu.be' || host.endsWith('youtube.com')) return 'YouTube';
  if (host.endsWith('vimeo.com')) return 'Vimeo';
  return host;
}

// The links open in the same window: a new one would keep the page's own limits (no scripts), in
// which a video or a map doesn't work.
const CARD = 'border:1px solid #e5e7eb;border-radius:12px;padding:1em 1.25em';
const ROW = 'display:flex;flex-wrap:wrap;gap:1em;margin:1.5em 0';

export function renderRichBlock(b: RichBlock): string {
  switch (b.type) {
    case 'video':
      return (
        `<p><a href="${escapeHtml(b.url)}" rel="noreferrer" ` +
        `style="display:block;${CARD};background:#111827;color:#fff;text-decoration:none;text-align:center;padding:3em 1.25em">` +
        `<span aria-hidden="true" style="font-size:2em">▶</span><br><strong>${escapeHtml(b.title)}</strong><br>` +
        `<small>Watch on ${escapeHtml(videoSite(b.url))}</small></a></p>`
      );
    case 'columns':
      return `<div style="${ROW}">${b.columns
        .map(
          (c) =>
            `<div style="flex:1 1 12rem">${c.title === undefined || c.title === '' ? '' : `<h2>${escapeHtml(c.title)}</h2>`}${renderBody(c.text).html}</div>`,
        )
        .join('')}</div>`;
    case 'reviews':
      return `<div style="${ROW}">${b.items
        .map(
          (r) =>
            `<figure style="flex:1 1 14rem;margin:0;${CARD}">` +
            (r.stars === undefined
              ? ''
              : `<div role="img" aria-label="${String(r.stars)} out of 5 stars">${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)}</div>`) +
            `<blockquote style="margin:.4em 0">${escapeHtml(r.text)}</blockquote><figcaption>${escapeHtml(r.name)}</figcaption></figure>`,
        )
        .join('')}</div>`;
    case 'map':
      return (
        `<p style="${CARD}">${escapeHtml(b.address)}<br><a rel="noreferrer" ` +
        `href="https://www.openstreetmap.org/search?query=${encodeURIComponent(b.address)}">Open the map (OpenStreetMap)</a></p>`
      );
    case 'prices':
      return `<ul style="list-style:none;padding:0;margin:1.5em 0">${b.items
        .map(
          (p) =>
            `<li style="${CARD};margin:.6em 0"><span style="display:flex;justify-content:space-between;gap:1em"><strong>${escapeHtml(p.name)}</strong><strong>${escapeHtml(p.price)}</strong></span>${p.note === undefined || p.note === '' ? '' : escapeHtml(p.note)}</li>`,
        )
        .join('')}</ul>`;
  }
}

/** Every word of such a block, for the check of how much a page says. */
export function richBlockText(b: RichBlock): string {
  switch (b.type) {
    case 'video':
      return b.title;
    case 'columns':
      return b.columns.map((c) => `${c.title ?? ''} ${c.text}`).join(' ');
    case 'reviews':
      return b.items.map((r) => r.text).join(' ');
    case 'map':
      return b.address;
    case 'prices':
      return b.items.map((p) => `${p.name} ${p.note ?? ''}`).join(' ');
  }
}
