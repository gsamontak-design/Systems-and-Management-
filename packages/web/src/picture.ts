/**
 * Pictures for emails and posts, drawn from words, colours, shapes and the person's own photo.
 * This makes the drawing (an SVG over the photo); the screen turns it into a picture file.
 */
export const LAYOUTS = {
  banner: { label: 'Banner', width: 1200, height: 500 },
  poster: { label: 'Poster', width: 1080, height: 1080 },
  quote: { label: 'Quote', width: 1080, height: 1080 },
  sale: { label: 'Offer', width: 1080, height: 1080 },
  photo: { label: 'With your photo', width: 1200, height: 900 },
} as const;
export type Layout = keyof typeof LAYOUTS;

export interface Colours {
  back: string;
  accent: string;
}
export const LOOKS: Record<string, { label: string; colours: Colours }> = {
  brand: { label: 'Your brand', colours: { back: '#f5f1e8', accent: '#1f5c4a' } },
  warm: { label: 'Warm', colours: { back: '#fde8d7', accent: '#b8431f' } },
  fresh: { label: 'Fresh', colours: { back: '#e3f4ea', accent: '#116149' } },
  night: { label: 'Night', colours: { back: '#14213d', accent: '#fca311' } },
  soft: { label: 'Soft', colours: { back: '#f3e9f5', accent: '#6b3fa0' } },
};

export interface PictureDesign {
  layout: Layout;
  colours: Colours;
  heading: string;
  line: string;
  button: string;
}

/** Text broken at spaces into lines of at most `max` characters; the last says "…" when cut. */
export function wrapWords(text: string, max: number, most: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/).filter((w) => w !== '')) {
    // A word longer than a line is cut into pieces.
    for (let at = 0; at < word.length; at += max) {
      const piece = word.slice(at, at + max);
      const last = lines.at(-1);
      if (last === undefined || last.length + 1 + piece.length > max) lines.push(piece);
      else lines[lines.length - 1] = `${last} ${piece}`;
    }
  }
  if (lines.length <= most) return lines;
  const kept = lines.slice(0, most);
  kept[most - 1] = `${(kept[most - 1] ?? '').slice(0, max - 1)}…`;
  return kept;
}

const SIGNS: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const safe = (text: string) => text.replace(/[&<>"']/g, (c) => SIGNS[c] ?? '');
const colour = (c: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#888888');

/** How light a colour is, 0 to 1 (WCAG). */
function light(hex: string): number {
  const part = (at: number) => {
    const v = parseInt(hex.slice(at, at + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}
export function contrast(a: string, b: string): number {
  const [x, y] = [light(colour(a)), light(colour(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** Black or white, whichever is easier to read on a colour. */
export const readableOn = (back: string) =>
  contrast(back, '#ffffff') >= contrast(back, '#1a1a1a') ? '#ffffff' : '#1a1a1a';

interface Words {
  x: number;
  y: number;
  size: number;
  max: number;
  most: number;
  fill: string;
  bold?: boolean;
  middle?: boolean;
}
/** Lines of text; gives back where the next thing can start. */
function words(text: string, o: Words): { svg: string; end: number } {
  const lines = wrapWords(text, o.max, o.most);
  const step = o.size * 1.18;
  return {
    svg: lines
      .map(
        (t, i) =>
          `<text x="${String(o.x)}" y="${String(Math.round(o.y + step * i))}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="${String(o.size)}" font-weight="${o.bold === true ? '700' : '400'}"${o.middle === true ? ' text-anchor="middle"' : ''} fill="${o.fill}">${safe(t)}</text>`,
      )
      .join(''),
    end: o.y + step * lines.length,
  };
}

function button(text: string, x: number, y: number, back: string, middle: boolean): string {
  const label = text.trim().slice(0, 30);
  if (label === '') return '';
  const width = Math.round(label.length * 21 + 90);
  const left = middle ? Math.round(x - width / 2) : x;
  return (
    `<rect x="${String(left)}" y="${String(Math.round(y))}" width="${String(width)}" height="84" rx="42" fill="${back}"/>` +
    `<text x="${String(left + width / 2)}" y="${String(Math.round(y + 54))}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="36" font-weight="700" fill="${readableOn(back)}">${safe(label)}</text>`
  );
}

/** Where the person's photo goes; the drawing leaves that part open. */
export function photoPlace(layout: Layout) {
  const { width, height } = LAYOUTS[layout];
  return layout === 'photo' ? { x: 0, y: 0, width, height: Math.round(height * 0.6) } : null;
}

export function pictureSvg(d: PictureDesign, hasPhoto = false): string {
  const { width, height } = LAYOUTS[d.layout];
  const back = colour(d.colours.back);
  const accent = colour(d.colours.accent);
  const ink = readableOn(back);
  // An accent too close to the background would hide the words, so then they are plain.
  const strong = contrast(back, accent) >= 3 ? accent : ink;
  const fill = (x: number, y: number, w: number, h: number, c: string) =>
    `<rect x="${String(x)}" y="${String(y)}" width="${String(w)}" height="${String(h)}" fill="${c}"/>`;
  const circle = (x: number, y: number, r: number, o: number) =>
    `<circle cx="${String(x)}" cy="${String(y)}" r="${String(r)}" fill="${accent}" fill-opacity="${String(o)}"/>`;
  let body = '';
  if (d.layout === 'banner') {
    const h = words(d.heading, {
      x: 80,
      y: 170,
      size: 76,
      max: 19,
      most: 2,
      fill: ink,
      bold: true,
    });
    const l = words(d.line, { x: 80, y: h.end + 5, size: 34, max: 42, most: 2, fill: ink });
    body =
      fill(0, 0, width, height, back) +
      circle(1080, 90, 260, 1) +
      circle(960, 430, 150, 0.35) +
      h.svg +
      l.svg +
      button(d.button, 80, Math.min(l.end, 390), strong, false);
  } else if (d.layout === 'photo') {
    const top = photoPlace('photo')?.height ?? 0;
    const h = words(d.heading, {
      x: 60,
      y: top + 95,
      size: 66,
      max: 31,
      most: 2,
      fill: ink,
      bold: true,
    });
    const l = words(d.line, { x: 60, y: h.end, size: 34, max: 60, most: 1, fill: ink });
    body =
      (hasPhoto ? '' : fill(0, 0, width, top, accent)) +
      fill(0, top, width, height - top, back) +
      fill(0, top, width, 10, accent) +
      h.svg +
      l.svg +
      button(d.button, 60, Math.min(l.end, height - 104), strong, false);
  } else if (d.layout === 'sale') {
    const on = readableOn(accent);
    const h = words(d.heading, {
      x: 540,
      y: 430,
      size: 104,
      max: 14,
      most: 3,
      fill: on,
      bold: true,
      middle: true,
    });
    const l = words(d.line, {
      x: 540,
      y: h.end,
      size: 42,
      max: 34,
      most: 2,
      fill: on,
      middle: true,
    });
    body =
      fill(0, 0, width, height, back) +
      `<circle cx="540" cy="540" r="490" fill="${accent}"/>` +
      h.svg +
      l.svg +
      button(d.button, 540, Math.min(l.end, 860), back, true);
  } else {
    const quote = d.layout === 'quote';
    const h = words(d.heading, {
      x: 90,
      y: quote ? 400 : 300,
      size: quote ? 80 : 112,
      max: quote ? 21 : 14,
      most: quote ? 5 : 4,
      fill: quote ? ink : strong,
      bold: true,
    });
    const l = words(d.line, { x: 90, y: h.end + 20, size: 44, max: 37, most: 3, fill: ink });
    body =
      fill(0, 0, width, height, back) +
      (quote
        ? `<text x="80" y="330" font-family="Georgia, serif" font-size="360" fill="${strong}">“</text>`
        : circle(980, 1000, 300, 1) + fill(90, 130, 160, 16, strong)) +
      h.svg +
      l.svg +
      button(d.button, 90, Math.min(l.end + 10, 930), strong, false);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}">${body}</svg>`;
}
