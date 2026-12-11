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
  | { type: 'image'; src: string; alt: string }
  | { type: 'divider' }
) & { look?: Look };

/** The whole email's look: page and card colours, text, buttons, font. */
export interface Design {
  bg?: string;
  card?: string;
  text?: string;
  accent?: string;
  font?: 'sans' | 'serif' | 'rounded';
}

// Same patterns as core's renderBody, so the designer only writes what the sender understands.
const BUTTON = /^>> \[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
const IMAGE = /^!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)$/;
const STYLE = /^% (?:(?:align=(?:left|center|right)|(?:color|bg)=#[0-9a-fA-F]{6}) ?)+$/;
const DESIGN =
  /^%% (?:(?:(?:bg|card|text|accent)=#[0-9a-fA-F]{6}|font=(?:sans|serif|rounded)) ?)+$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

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
    .map((whole): EmailBlock => {
      const first = whole.split('\n')[0] ?? '';
      const styled = STYLE.test(first);
      const b = styled ? whole.slice(first.length).trim() : whole;
      const look = styled ? { look: pairs(first) as Look } : {};
      const lines = b.split('\n');
      if (lines.length === 1 && /^-{3,}$/.test(b)) return { type: 'divider', ...look };
      const button = BUTTON.exec(b);
      if (lines.length === 1 && button !== null) {
        return { type: 'button', label: button[1] ?? '', url: button[2] ?? '', ...look };
      }
      const image = IMAGE.exec(b);
      if (lines.length === 1 && image !== null) {
        return { type: 'image', alt: image[1] ?? '', src: image[2] ?? '', ...look };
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
    case 'image':
      return /^https?:\/\/\S+$/.test(b.src.trim())
        ? `![${b.alt.replace(/[[\]\n]/g, ' ').trim()}](${b.src.trim()})`
        : '';
    case 'divider':
      return '---';
  }
}

export function writeEmail(blocks: EmailBlock[], design: Design = {}): string {
  return [
    tag('%%', design),
    ...blocks.map((b) => {
      const text = blockText(b);
      const look = tag('%', b.look ?? {});
      return text === '' || look === '' ? text : `${look}\n${text}`;
    }),
  ]
    .filter((x) => x !== '')
    .join('\n\n');
}
