/**
 * About how an email looks in Gmail or Outlook, made on this computer by changing the email
 * itself: no mail app is asked, so it is an approximation. It covers the differences that
 * trip most emails up, not every one:
 *   - Outlook for Windows ignores rounded corners and maximum widths;
 *   - with pictures off, only their descriptions show;
 *   - in dark mode most apps flip the colours but not the pictures; Gmail in a browser doesn't.
 */
export interface InboxView {
  app: 'gmail' | 'outlook';
  phone: boolean;
  dark: boolean;
  pictures: boolean;
}

export const flipsColours = (v: InboxView): boolean => v.dark && !(v.app === 'gmail' && !v.phone);

const DARK =
  '<style>html{background:#fff;filter:invert(1) hue-rotate(180deg)}img{filter:invert(1) hue-rotate(180deg)}</style>';

export function inboxDocument(html: string, view: InboxView): string {
  let out = html
    .replace(/^<!doctype html>/i, '')
    // Only to look at, so nothing in it leads anywhere.
    .replace(/ href="[^"]*"/g, ' href="#"');
  if (view.app === 'outlook' && !view.phone) {
    out = out.replace(/(?:border-radius|max-width)\s*:[^;"]*;?/g, '');
  }
  if (!view.pictures) {
    out = out.replace(/<img\b[^>]*>/g, (img) => {
      const alt = /\balt="([^"]*)"/.exec(img)?.[1] ?? '';
      return `<span style="display:inline-block;border:1px solid #bbb;color:#555;padding:12px;font-size:13px">${alt === '' ? 'Picture without a description' : alt}</span>`;
    });
  }
  const page =
    'body{margin:0;padding:12px;font-family:system-ui,sans-serif;line-height:1.5}img{max-width:100%}';
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${page}</style>${flipsColours(view) ? DARK : ''}${out}`;
}
