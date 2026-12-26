import { extname, posix } from 'node:path';
import { z } from 'zod';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { runMacScript, type MacScriptOptions } from '../service/readDocuments.js';
import { fileKind } from '../util/fileKind.js';
import { openZip, type Zip } from '../util/zip.js';
import { decodeEntities } from '../workflows/pageText.js';

/**
 * A design made in Canva or another program, brought into the email designer as blocks: a
 * picture, one page of a PDF, or an email saved as HTML, alone or in a zip with its pictures.
 *
 * Nothing of the HTML itself is kept. Its words, links, buttons and pictures are written anew in
 * SAM's own plain format, so no script, style or form can come along, whoever made the file.
 */
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_HTML = 1024 * 1024;
const MAX_PICTURES = 30;
const MAX_BLOCKS = 200;

export interface ImportedDesign {
  /** In SAM's email format; pictures from the file stand in it as `sam:design-<n>`. */
  body: string;
  pictures: { key: string; name: string; data: string }[];
  /** What to look at, in plain words. */
  notes: string[];
  /** Of a PDF; anything else is one. */
  pages: number;
}

export type PageReader = (
  bytes: Buffer,
  page: number,
) => Promise<{ pages: number; picture: string }>;

/** One page of a PDF as a JPEG, made by the Mac's own PDFKit. */
export const macPageReader =
  (folder: string, options: MacScriptOptions = {}): PageReader =>
  (bytes, page) =>
    runMacScript(
      folder,
      bytes,
      {
        script: `ObjC.import('PDFKit'); ObjC.import('AppKit');
function read(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil() || doc.isLocked) throw new Error('not read');
  const pages = Number(doc.pageCount);
  if (${String(page)} > pages) return JSON.stringify({ pages: pages, picture: '' });
  const image = doc.pageAtIndex(${String(page - 1)}).thumbnailOfSizeForBox($.NSMakeSize(1200, 4800), 0);
  const bits = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
  const jpeg = bits.representationUsingTypeProperties(3, $({ NSImageCompressionFactor: 0.85 }));
  return JSON.stringify({ pages: pages, picture: jpeg.base64EncodedStringWithOptions(0).js });
}`,
        notMac:
          'A PDF can only be turned into a picture in SAM on a Mac. Save it as a PNG instead.',
        failed:
          'This PDF could not be read. It may be locked or damaged. Save it as a PNG instead.',
      },
      { timeoutMs: 45_000, ...options },
    );

const inputSchema = z
  .object({
    name: z.string().max(300),
    data: z
      .string()
      .min(1, 'the file is empty')
      .max(Math.ceil(MAX_BYTES / 3) * 4, 'the file is larger than 10 MB')
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'is not a file'),
    /** Which page of a PDF. */
    page: z.number().int().min(1).max(500).default(1),
  })
  .strict();

interface Tag {
  name: string;
  close: boolean;
  attributes: string;
}

/** Tags and the text between them, in order. Never slower than one look at each letter. */
function* pieces(html: string): Generator<string | Tag> {
  let at = 0;
  /** Once no closing quote is left, none is looked for again. */
  const none = { '"': false, "'": false };
  while (at < html.length) {
    const open = html.indexOf('<', at);
    const textEnd = open === -1 ? html.length : open;
    if (textEnd > at) yield html.slice(at, textEnd);
    if (open === -1) return;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end === -1) return;
      at = end + 3;
      continue;
    }
    const head = /^<(\/?)([a-z][a-z0-9:]*)/i.exec(html.slice(open, open + 40));
    if (head === null) {
      const next = html[open + 1] ?? '';
      const end = /[!?/]/.test(next) ? html.indexOf('>', open) : open;
      if (end === open) yield '<';
      if (end === -1) return;
      at = end + 1;
      continue;
    }
    let i = open + head[0].length;
    while (i < html.length && html[i] !== '>') {
      const c = html[i];
      if ((c === '"' || c === "'") && !none[c]) {
        const end = html.indexOf(c, i + 1);
        if (end === -1) none[c] = true;
        else i = end;
      }
      i += 1;
    }
    yield {
      name: (head[2] ?? '').toLowerCase(),
      close: head[1] === '/',
      attributes: html.slice(open + head[0].length, i),
    };
    at = i + 1;
  }
}

const attribute = (attributes: string, name: string): string => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(
    attributes.slice(0, 200_000),
  );
  return decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
};

/** One value from a style, such as the size of the letters. */
const styled = (style: string, name: string): string =>
  new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]*)`, 'i').exec(style)?.[1]?.trim() ?? '';

function hexColour(value: string): string | null {
  const hex = /#([0-9a-f]{6}|[0-9a-f]{3})\b/i.exec(value)?.[1];
  if (hex !== undefined) return `#${hex.length === 3 ? hex.replace(/./g, '$&$&') : hex}`;
  const rgb = /rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)/i.exec(value);
  return rgb === null
    ? null
    : `#${rgb
        .slice(1)
        .map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0'))
        .join('')}`;
}

/** A web address SAM's format can hold, or an empty text. */
function webAddress(raw: string): string {
  if (!/^https?:\/\//i.test(raw) || raw.length > 2000) return '';
  try {
    return new URL(raw).href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch {
    return '';
  }
}

/** Words as words: nothing in them may work as SAM's own marks for links, fields or blocks. */
const words = (text: string) =>
  decodeEntities(text)
    .replace(/(?:[\s\u200b-\u200f\u2028\u2029\ufeff\u00ad]|\u034f)+/g, ' ')
    .replaceAll('[', '(')
    .replaceAll(']', ')')
    .replace(/\*\*+/g, '*')
    .replace(/\{\{+/g, '{')
    .replace(/\}\}+/g, '}');
const line = (l: string) =>
  l
    .replace(/ {2,}/g, ' ')
    .trim()
    .replace(/^(?=#{2,3} |>>|%|::|\|\||-{3,}|- )/, '\u200b');

const VOID = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'col', 'wbr', 'source', 'area']);
const SKIP = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'svg', 'object', 'iframe', 'select', 'textarea']); // prettier-ignore
const INLINE = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'span', 'font', 'small', 'big', 'sup', 'sub', 'label', 'code', 'wbr', 'abbr']); // prettier-ignore

interface Open {
  tag: string;
  align: string;
  size: number;
  hidden: boolean;
  bold: boolean;
  item: boolean;
  heading: boolean;
  /** What its background was, for a button made of a coloured cell. */
  fill: string | null;
  link: { url: string; at: number; button: boolean } | null;
}

function blocksOf(html: string, picture: (src: string) => string | null): string[] {
  const out: string[] = [];
  const root: Open = {
    ...{ tag: '', align: '', size: 0, hidden: false, bold: false, item: false, heading: false },
    ...{ fill: null, link: null },
  };
  const stack: Open[] = [root];
  let text = '';
  let big = false;
  let items: string[] = [];
  const top = () => stack.at(-1) ?? root;
  const put = (block: string, align: string, bg: string | null = null) => {
    const look = [
      align === 'center' || align === 'right' ? `align=${align}` : '',
      bg === null ? '' : `bg=${bg}`,
    ].filter((x) => x !== '');
    if (out.length < MAX_BLOCKS) {
      out.push(look.length === 0 ? block : `% ${look.join(' ')}\n${block}`);
    }
  };
  const endList = () => {
    if (items.length > 0) put(items.map((x) => `- ${x}`).join('\n'), '');
    items = [];
  };
  /** The words so far become a block of their own. */
  const flush = () => {
    const here = top();
    const lines = text
      .replace(/\*\*(\s*)\*\*/g, '$1')
      .split('\n')
      .map(line)
      .filter((l) => l !== '');
    const heading = (here.heading || big) && lines.join(' ').length <= 150;
    text = '';
    big = false;
    if (lines.length === 0) return;
    if (here.item) {
      items.push(lines.join(' '));
      return;
    }
    endList();
    put(heading ? `## ${lines.join(' ').replaceAll('**', '')}` : lines.join('\n'), here.align);
  };
  /** A box inside a link is part of the link's words, not a block of its own. */
  const inLink = () => stack.some((o) => o.link !== null);
  const close = (name: string) => {
    const at = stack.findLastIndex((o) => o.tag === name);
    if (at <= 0) return;
    for (const o of stack.slice(at).reverse()) {
      if (o.link === null) continue;
      const { url, button, at: start } = o.link;
      const inside = text.slice(o.link.at).replaceAll('**', '').replace(/\s+/g, ' ').trim();
      o.link = null;
      if (inside === '' || url === '') continue;
      text = text.slice(0, start);
      if (button) {
        flush();
        endList();
        put(`>> [${inside}](${url})`, o.align, o.fill);
      } else text += `[${inside}](${url})`;
    }
    if (!INLINE.has(name)) {
      if (inLink()) text += ' ';
      else flush();
    }
    stack.splice(at);
  };
  for (const p of pieces(html)) {
    const here = top();
    if (typeof p === 'string') {
      if (here.hidden) continue;
      const said = words(p);
      if (said.trim() === '') {
        if (text !== '' && !/\s$/.test(text)) text += ' ';
        continue;
      }
      if (here.size >= 24) big = true;
      text += here.bold && !inLink() ? said.replace(/\S(?:.*\S)?/s, '**$&**') : said;
      continue;
    }
    if (p.close) {
      close(p.name);
      continue;
    }
    if (p.name === 'br') {
      text += '\n';
      continue;
    }
    const style = attribute(p.attributes, 'style');
    if (p.name === 'hr' && !here.hidden) {
      flush();
      endList();
      put('---', '');
    }
    if (p.name === 'img' && !here.hidden) {
      const dot = ['width', 'height'].some((n) =>
        /^[012](?:px)?$/.test(attribute(p.attributes, n) || styled(style, n)),
      );
      const src = dot ? null : picture(attribute(p.attributes, 'src'));
      if (src !== null) {
        const link = stack.findLast((o) => o.link !== null)?.link;
        flush();
        endList();
        const image = `![${words(attribute(p.attributes, 'alt')).trim()}](${src})`;
        const url = link?.url ?? '';
        put(url === '' ? image : `[${image}](${url})`, here.align);
        if (link != null) link.at = 0;
      }
    }
    if (VOID.has(p.name)) continue;
    if (!INLINE.has(p.name)) {
      if (inLink()) text += ' ';
      else flush();
    }
    // A list item, paragraph or cell that is never closed ends where the next one starts.
    if (['li', 'p'].includes(p.name) && top().tag === p.name) stack.pop();
    const parent = top();
    const size = Number(/^([\d.]+)px/.exec(styled(style, 'font-size'))?.[1] ?? parent.size);
    const weight = styled(style, 'font-weight');
    const fill =
      hexColour(styled(style, 'background-color') || styled(style, 'background')) ??
      hexColour(attribute(p.attributes, 'bgcolor'));
    stack.push({
      tag: p.name,
      align: (
        styled(style, 'text-align') ||
        attribute(p.attributes, 'align') ||
        (p.name === 'center' ? 'center' : parent.align)
      ).toLowerCase(),
      size,
      hidden:
        parent.hidden ||
        SKIP.has(p.name) ||
        /^none/i.test(styled(style, 'display')) ||
        /^hidden/i.test(styled(style, 'visibility')) ||
        /^0(?:px)?$/.test(styled(style, 'font-size')),
      bold: weight === '' ? parent.bold || p.name === 'b' || p.name === 'strong' : /bold|[6-9]00/.test(weight), // prettier-ignore
      item: p.name === 'li' || (parent.item && p.name !== 'table'),
      heading: /^h[1-4]$/.test(p.name) || parent.heading,
      // Only the cell or link right around the words makes a button's colour.
      fill: fill ?? (INLINE.has(p.name) || p.name === 'a' ? parent.fill : null),
      link:
        p.name === 'a'
          ? {
              url: webAddress(attribute(p.attributes, 'href')),
              at: text.length,
              button:
                fill !== null ||
                (parent.fill !== null && ['td', 'th'].includes(parent.tag)) ||
                /\b(?:btn|button)/i.test(attribute(p.attributes, 'class')),
            }
          : null,
    });
  }
  flush();
  endList();
  return out;
}

/** The email in a zip: the HTML file nearest to the top, by its shortest name. */
function emailIn(zip: Zip): string {
  const pages = zip.names
    .filter((n) => /\.html?$/i.test(n) && !/(?:^|\/)(?:__MACOSX|\._)/.test(n))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
  if (pages[0] === undefined) {
    throw new SamError(
      'VALIDATION',
      'There is no email in this zip. Export the design as an email in HTML, or as a PNG.',
    );
  }
  return pages[0];
}

function fromHtml(html: string, file: (src: string) => Buffer | null): ImportedDesign {
  if (html.length > MAX_HTML) {
    throw new SamError('VALIDATION', 'This email has more than 1 MB of HTML. Export it as a PNG.');
  }
  const pictures = new Map<string, ImportedDesign['pictures'][number]>();
  let online = 0;
  let missing = 0;
  const blocks = blocksOf(html, (src) => {
    const known = pictures.get(src);
    if (known !== undefined) return `sam:${known.key}`;
    const web = webAddress(src);
    if (web !== '') {
      online += 1;
      return web;
    }
    const inside = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(src)?.[1];
    const bytes = inside === undefined ? file(src) : Buffer.from(inside, 'base64');
    const kind = bytes === null ? null : fileKind(bytes);
    if (bytes === null || kind === null || kind === 'pdf' || pictures.size >= MAX_PICTURES) {
      missing += 1;
      return null;
    }
    const key = `design-${String(pictures.size)}`;
    const name = inside === undefined ? posix.basename(src).slice(0, 100) : `picture.${kind}`;
    pictures.set(src, { key, name, data: bytes.toString('base64') });
    return `sam:${key}`;
  });
  if (blocks.length === 0) {
    throw new SamError('VALIDATION', 'SAM found no words or pictures in this email');
  }
  const count = (n: number) => `${String(n)} ${n === 1 ? 'picture' : 'pictures'}`;
  return {
    pages: 1,
    body: blocks.join('\n\n'),
    pictures: [...pictures.values()],
    notes: [
      'SAM took over the words, links, buttons and pictures. Its colours and columns stay behind: choose yours in the designer.',
      'SAM adds its own unsubscribe link when it sends. Take out an old one if the design had it.',
      ...(online === 0
        ? []
        : [
            `${count(online)} still ${online === 1 ? 'comes' : 'come'} from another website. Upload ${online === 1 ? 'it' : 'them'} here if you want to be sure ${online === 1 ? 'it stays' : 'they stay'}.`,
          ]),
      ...(missing === 0
        ? []
        : [
            `${count(missing)} could not be brought in: not in the file, or not a PNG, JPEG, GIF or WebP.`,
          ]),
    ],
  };
}

/** What the file holds, as blocks for the email designer. Nothing is saved here. */
export async function importDesign(input: unknown, page: PageReader): Promise<ImportedDesign> {
  const v = parseInput(inputSchema, input, 'design');
  const bytes = Buffer.from(v.data, 'base64');
  const kind = fileKind(bytes);
  const base = v.name.slice(0, v.name.length - extname(v.name).length) || 'design';
  const only = (name: string, data: string, notes: string[], pages = 1): ImportedDesign => ({
    pages,
    body: '![](sam:design-0)',
    pictures: [{ key: 'design-0', name, data }],
    notes: [
      ...notes,
      'The whole design is one picture now. Say below what it shows, for people who cannot see it, and where a click on it leads.',
    ],
  });
  if (kind === 'pdf') {
    const { pages, picture } = await page(bytes, v.page);
    if (picture === '') {
      throw new SamError('VALIDATION', `This PDF has ${String(pages)} ${pages === 1 ? 'page' : 'pages'}`); // prettier-ignore
    }
    return only(
      `${base}.jpg`,
      picture,
      pages === 1 ? [] : [`This is page ${String(v.page)} of ${String(pages)}.`],
      pages,
    );
  }
  if (kind !== null) return only(v.name, v.data, []);
  if (bytes.subarray(0, 2).toString('latin1') === 'PK') {
    const zip = openZip(bytes);
    const at = emailIn(zip);
    return fromHtml(zip.text(at) ?? '', (src) => {
      let path = src.replace(/[?#].*$/, '');
      try {
        path = decodeURIComponent(path);
      } catch {
        // Written as it is.
      }
      return zip.bytes(posix.join(posix.dirname(at), path));
    });
  }
  const html = bytes.toString('utf8');
  if (!/<[a-z!][^<]*>/i.test(html.slice(0, 5000)) || html.includes('\0')) {
    throw new SamError(
      'VALIDATION',
      'SAM can bring in a PNG, JPEG, GIF or WebP picture, a PDF, or an email in HTML, also in a zip',
    );
  }
  return fromHtml(html, () => null);
}
