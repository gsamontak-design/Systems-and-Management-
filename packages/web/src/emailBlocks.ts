/** SAM's email format as blocks for the designer, and back. */
export interface Look {
  align?: 'left' | 'center' | 'right';
  color?: string;
  bg?: string;
}
export type EmailBlock = (
  | { type: 'heading'; text: string }
  | { type: 'text'; text: string }
  | { type: 'list'; items: string }
  | { type: 'button'; label: string; url: string }
  | { type: 'image'; src: string; alt: string; url?: string }
  | { type: 'divider' }
  | { type: 'spacer'; size: number }
  | { type: 'social'; links: { label: string; url: string }[] }
  | { type: 'video'; label: string; url: string }
  | { type: 'countdown'; date: string; words: string }
  | { type: 'product'; card: Card }
  | { type: 'columns'; cards: Card[] }
  /** A block kept once for many emails; the email only names it. */
  | { type: 'saved'; id: string }
  /** Products chosen for each person from past orders. */
  | { type: 'suggested'; count: number; label: string; url: string }
) & { look?: Look; when?: When };

/** Shows a block only to people on (or not on) a list. */
export interface When {
  list: string;
  on: boolean;
}

/** What a product box or one column holds; every part is optional. */
export interface Card {
  src: string;
  alt: string;
  title: string;
  price: string;
  text: string;
  label: string;
  url: string;
}
export const emptyCard = (): Card => ({
  src: '',
  alt: '',
  title: '',
  price: '',
  text: '',
  label: '',
  url: '',
});

/** The whole email's look: page and card colours, text, buttons, font. */
export interface Design {
  bg?: string;
  card?: string;
  text?: string;
  accent?: string;
  font?: 'sans' | 'serif' | 'rounded' | 'modern' | 'elegant';
}

// Same patterns as core's renderBody, so the designer only writes what the sender understands.
// A button may lead to an address from the person's record: `{{custom.page | https://…}}`.
const TARGET = String.raw`(?:https?:\/\/|(?=\{\{))(?:\{\{[^{}\n]*\}\}|[^\s(){}])+`;
const BUTTON = new RegExp(String.raw`^>> \[([^\]]+)\]\((${TARGET})\)$`);
const GOES_TO = new RegExp(`^${TARGET}$`);
const SAVED = /^:: saved ([A-Za-z0-9_-]{1,64})$/;
const SUGGESTED = /^:: suggested ([1-6])(?: \[([^\]]+)\]\((https?:\/\/[^\s)]+)\))?$/;
const IMAGE = /^!\[([^\]]*)\]\((https?:\/\/[^\s)]+|sam:[A-Za-z0-9_-]{6,64})\)$/;
const LINKED_IMAGE =
  /^\[(!\[[^\]]*\]\((?:https?:\/\/[^\s)]+|sam:[A-Za-z0-9_-]{6,64})\))\]\((https?:\/\/[^\s)]+)\)$/;
const STYLE = /^% (?:(?:align=(?:left|center|right)|(?:color|bg)=#[0-9a-fA-F]{6}) ?)+$/;
const WHEN = /^%\? (on|not)=([A-Za-z0-9_-]{1,64})$/;
const DESIGN =
  /^%% (?:(?:(?:bg|card|text|accent)=#[0-9a-fA-F]{6}|font=(?:sans|serif|rounded|modern|elegant)) ?)+$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const SPACE = /^:: space (\d{1,3})$/;
const VIDEO = /^:: video \[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
const COUNTDOWN = /^:: countdown (\d{4}-\d{2}-\d{2})(?: (.+))?$/;
const LINK = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
const PIC = /^(?:https?:\/\/\S+|sam:[A-Za-z0-9_-]{6,64})$/;
const flat = (s: string) => s.replace(/[[\]\n]/g, ' ').trim();

function readCard(lines: string[]): Card {
  const card = emptyCard();
  const text: string[] = [];
  for (const l of lines) {
    const image = IMAGE.exec(l);
    const button = BUTTON.exec(l);
    const price = /^\*\*([^*]+)\*\*$/.exec(l);
    if (image !== null) Object.assign(card, { alt: image[1] ?? '', src: image[2] ?? '' });
    else if (button !== null) Object.assign(card, { label: button[1] ?? '', url: button[2] ?? '' });
    else if (l.startsWith('### ')) card.title = l.slice(4);
    else if (price !== null) card.price = price[1] ?? '';
    else text.push(l);
  }
  card.text = text.join('\n');
  return card;
}

function writeCard(c: Card): string[] {
  return [
    PIC.test(c.src.trim()) ? `![${flat(c.alt)}](${c.src.trim()})` : '',
    c.title.trim() === '' ? '' : `### ${flat(c.title)}`,
    c.price.trim() === '' ? '' : `**${c.price.replace(/[*\n]/g, ' ').trim()}**`,
    // A text line that looks like one of the lines above would be read back as that line,
    // so it starts with an invisible zero-width space.
    ...c.text.split('\n').map((l) => l.trim().replace(/^(?=###|>>|!\[|\*\*|\|\||::)/, '\u200b')),
    c.label.trim() !== '' && GOES_TO.test(c.url.trim())
      ? `>> [${flat(c.label)}](${c.url.trim()})`
      : '',
  ].filter((l) => l !== '');
}

const pairs = (line: string): Record<string, string> =>
  Object.fromEntries(
    line
      .split(' ')
      .slice(1)
      .filter(Boolean)
      .map((p) => p.split('=') as [string, string]),
  );
const tag = (start: string, o: object): string => {
  const parts = Object.entries(o)
    .filter(([k, v]) => typeof v === 'string' && (k === 'align' || k === 'font' || HEX.test(v)))
    .map(([k, v]) => `${k}=${String(v)}`);
  return parts.length === 0 ? '' : `${start} ${parts.join(' ')}`;
};

function chunks(body: string): string[] {
  return body
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');
}

export function parseDesign(body: string): Design {
  const d = chunks(body).find((b) => DESIGN.test(b));
  return d === undefined ? {} : pairs(d);
}

export function parseEmail(body: string): EmailBlock[] {
  return chunks(body)
    .filter((b) => !DESIGN.test(b))
    .map((full): EmailBlock => {
      const top = full.split('\n')[0] ?? '';
      const cond = WHEN.exec(top);
      const whole = cond === null ? full : full.slice(top.length).trim();
      const first = whole.split('\n')[0] ?? '';
      const styled = STYLE.test(first);
      const b = styled ? whole.slice(first.length).trim() : whole;
      const look = {
        ...(styled ? { look: pairs(first) as Look } : {}),
        ...(cond === null ? {} : { when: { list: cond[2] ?? '', on: cond[1] === 'on' } }),
      };
      const lines = b.split('\n');
      if (lines.length === 1 && /^-{3,}$/.test(b)) return { type: 'divider', ...look };
      const space = SPACE.exec(b);
      if (lines.length === 1 && space !== null)
        return { type: 'spacer', size: Number(space[1]), ...look };
      const video = VIDEO.exec(b);
      if (lines.length === 1 && video !== null)
        return { type: 'video', label: video[1] ?? '', url: video[2] ?? '', ...look };
      const count = COUNTDOWN.exec(b);
      if (lines.length === 1 && count !== null)
        return { type: 'countdown', date: count[1] ?? '', words: count[2] ?? '', ...look };
      if (lines[0] === ':: social') {
        const links = lines.slice(1).flatMap((l) => {
          const m = LINK.exec(l);
          return m === null ? [] : [{ label: m[1] ?? '', url: m[2] ?? '' }];
        });
        return { type: 'social', links, ...look };
      }
      if (lines[0] === ':: product')
        return { type: 'product', card: readCard(lines.slice(1)), ...look };
      if (lines[0] === ':: columns') {
        const cards = lines
          .slice(1)
          .join('\n')
          .split(/^\|\|$/m)
          .slice(0, 3)
          .map((c) => readCard(c.split('\n').filter((l) => l.trim() !== '')));
        return { type: 'columns', cards, ...look };
      }
      const saved = SAVED.exec(b);
      if (saved !== null) return { type: 'saved', id: saved[1] ?? '', ...look };
      const suggested = SUGGESTED.exec(b);
      if (suggested !== null) {
        const [, count, label = '', url = ''] = suggested;
        return { type: 'suggested', count: Number(count), label, url, ...look };
      }
      const button = BUTTON.exec(b);
      if (lines.length === 1 && button !== null) {
        return { type: 'button', label: button[1] ?? '', url: button[2] ?? '', ...look };
      }
      const [, inside, url] = LINKED_IMAGE.exec(b) ?? [];
      const image = IMAGE.exec(inside ?? b);
      if (lines.length === 1 && image !== null) {
        return {
          type: 'image',
          alt: image[1] ?? '',
          src: image[2] ?? '',
          ...(url === undefined ? {} : { url }),
          ...look,
        };
      }
      const heading = /^#{2,3} (.+)$/.exec(b);
      if (lines.length === 1 && heading !== null)
        return { type: 'heading', text: heading[1] ?? '', ...look };
      if (lines.every((l) => l.startsWith('- '))) {
        return { type: 'list', items: lines.map((l) => l.slice(2)).join('\n'), ...look };
      }
      return { type: 'text', text: b, ...look };
    });
}

function blockText(b: EmailBlock): string {
  switch (b.type) {
    case 'heading':
      return b.text.trim() === '' ? '' : `## ${b.text.trim()}`;
    case 'text':
      return b.text.trim();
    case 'list':
      return b.items
        .split('\n')
        .map((x) => x.trim())
        .filter((x) => x !== '')
        .map((x) => `- ${x}`)
        .join('\n');
    case 'button':
      return b.label.trim() === '' || b.url.trim() === ''
        ? ''
        : `>> [${b.label.trim()}](${b.url.trim()})`;
    case 'image': {
      const picture = PIC.test(b.src.trim()) ? `![${flat(b.alt)}](${b.src.trim()})` : '';
      const url = b.url?.trim() ?? '';
      return picture !== '' && /^https?:\/\/[^\s)]+\.[^\s)]+$/.test(url)
        ? `[${picture}](${url})`
        : picture;
    }
    case 'divider':
      return '---';
    case 'spacer':
      return `:: space ${String(Math.max(8, Math.min(120, Math.round(b.size))))}`;
    case 'social': {
      const links = b.links
        .filter((l) => l.label.trim() !== '' && /^https?:\/\/\S+$/.test(l.url.trim()))
        .map((l) => `[${flat(l.label)}](${l.url.trim()})`);
      return links.length === 0 ? '' : [':: social', ...links].join('\n');
    }
    case 'video':
      return b.label.trim() === '' || !/^https?:\/\/\S+$/.test(b.url.trim())
        ? ''
        : `:: video [${flat(b.label)}](${b.url.trim()})`;
    case 'countdown':
      return /^\d{4}-\d{2}-\d{2}$/.test(b.date)
        ? `:: countdown ${b.date}${b.words.trim() === '' ? '' : ` ${b.words.replace(/\n/g, ' ').trim()}`}`
        : '';
    case 'product': {
      const lines = writeCard(b.card);
      return lines.length === 0 ? '' : [':: product', ...lines].join('\n');
    }
    case 'saved':
      return b.id === '' ? '' : `:: saved ${b.id}`;
    case 'suggested':
      return `:: suggested ${String(b.count)}${
        b.label.trim() !== '' && /^https?:\/\/[^\s)]+\.[^\s)]+$/.test(b.url.trim())
          ? ` [${flat(b.label)}](${b.url.trim()})`
          : ''
      }`;
    case 'columns':
      // No blank lines inside: an empty column is just its `||`.
      return [
        ':: columns',
        ...b.cards.flatMap((c, k) => (k === 0 ? writeCard(c) : ['||', ...writeCard(c)])),
      ].join('\n');
  }
}

export function writeEmail(blocks: EmailBlock[], design: Design = {}): string {
  return [
    tag('%%', design),
    ...blocks.map((b) => {
      const text = blockText(b);
      const look = tag('%', b.look ?? {});
      const when = b.when === undefined ? '' : `%? ${b.when.on ? 'on' : 'not'}=${b.when.list}`;
      return text === '' ? '' : [when, look, text].filter((x) => x !== '').join('\n');
    }),
  ]
    .filter((x) => x !== '')
    .join('\n\n');
}
