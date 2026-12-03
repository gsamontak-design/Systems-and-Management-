/** SAM's email format as blocks for the designer, and back. */
export type EmailBlock =
  | { type: 'heading'; text: string }
  | { type: 'text'; text: string }
  | { type: 'list'; items: string }
  | { type: 'button'; label: string; url: string }
  | { type: 'divider' };

const BUTTON = /^>> \[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;

export function parseEmail(body: string): EmailBlock[] {
  return body
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '')
    .map((b): EmailBlock => {
      const lines = b.split('\n');
      if (lines.length === 1 && /^-{3,}$/.test(b)) return { type: 'divider' };
      const button = BUTTON.exec(b);
      if (lines.length === 1 && button !== null) {
        return { type: 'button', label: button[1] ?? '', url: button[2] ?? '' };
      }
      const heading = /^#{2,3} (.+)$/.exec(b);
      if (lines.length === 1 && heading !== null)
        return { type: 'heading', text: heading[1] ?? '' };
      if (lines.every((l) => l.startsWith('- '))) {
        return { type: 'list', items: lines.map((l) => l.slice(2)).join('\n') };
      }
      return { type: 'text', text: b };
    });
}

export function writeEmail(blocks: EmailBlock[]): string {
  return blocks
    .map((b) => {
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
        case 'divider':
          return '---';
      }
    })
    .filter((x) => x !== '')
    .join('\n\n');
}
