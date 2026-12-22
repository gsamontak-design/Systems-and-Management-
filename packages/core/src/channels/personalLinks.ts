import { TEMPLATE_TAG } from './templates.js';

/**
 * Links that differ per person: `>> [Your page]({{custom.page}})`, with an address to use
 * when the person has none, `({{custom.page | https://x.example}})`, or a detail inside an
 * address, `(https://x.example/hi?for={{firstName}})`.
 *
 * What a customer's record says is never trusted to be a safe address: a whole address must
 * be https with no sign-in details in it, and a detail is escaped and may not be part of the
 * site's name. Without a good address the button is left out, and a link in a sentence
 * becomes plain words.
 */
const TARGET = String.raw`(?:\{\{[^{}\n]*\}\}|[^\s(){}])+`;
const LINK = new RegExp(String.raw`(!?)\[([^\]\n]+)\]\((${TARGET})\)`, 'g');
/** A line that is only a link: a button, a picture, a video or one of the social links. */
const ALONE = new RegExp(String.raw`^(?:>> |:: video |!)?\[[^\]\n]*\]\(${TARGET}\)$`);
const WHOLE = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}$/;
const MAX = 2000;

/** An address from someone's record as one that is safe to link to, or null. */
export function safeAddress(value: string, http = false): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:' || (http && url.protocol === 'http:');
  if (!secure || url.username !== '' || url.password !== '') return null;
  if (!url.hostname.includes('.')) return null;
  const out = url.href.replace(/[(){}]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return out.length > MAX ? null : out;
}

function address(target: string, values: Record<string, string>): string | null {
  const whole = WHOLE.exec(target);
  if (whole !== null) {
    const [, field = '', fallback] = whole;
    // Shared values are typed by the team, not by a customer, so http is theirs to choose.
    return (
      safeAddress(values[field] ?? '', field.startsWith('shared.')) ??
      (fallback === undefined ? null : safeAddress(fallback))
    );
  }
  // A shared value may be the start of an address, such as {{shared.site}}/offers.
  const start = target.replace(/^\{\{\s*(shared\.[a-z0-9_]+)\s*\}\}/, (_m, f: string) =>
    (values[f] ?? '').trim(),
  );
  // Details may only come after the site's name.
  if (!/^https?:\/\/[^/?#{}@]+[/?#]/.test(start) && start.includes('{{')) return null;
  return safeAddress(
    start.replace(TEMPLATE_TAG, (_m, field: string, fallback: string | undefined) => {
      const value = (values[field] ?? '').trim();
      return encodeURIComponent(value === '' ? (fallback ?? '') : value);
    }),
    true,
  );
}

/** Fills in the links with personal fields; `sample` stands in for missing ones in a preview. */
export function fillPersonalLinks(
  text: string,
  values: Record<string, string>,
  sample?: string,
): string {
  return text
    .split(/(\n\s*\n)/)
    .map((block) => {
      const gone: string[] = [];
      const lines = block.split('\n').flatMap((line) => {
        const bad: string[] = [];
        const out = line.replace(LINK, (all, picture: string, label: string, target: string) => {
          if (!target.includes('{{')) return all;
          const url = address(target, values) ?? sample;
          if (url !== undefined) return `${picture}[${label}](${url})`;
          bad.push(label);
          return label;
        });
        if (bad.length === 0 || !ALONE.test(line.trim())) return [out];
        gone.push(line);
        return [];
      });
      // Nothing left but the look of a button that isn't there.
      if (gone.length > 0 && lines.every((l) => l.trim() === '' || /^(?:%\??|::) /.test(l)))
        return '';
      return lines.join('\n');
    })
    .join('');
}

/** Personal links nobody can get, as a detail is part of the site's own name. */
export function brokenPersonalLinks(text: string): string[] {
  return [...text.matchAll(LINK)].flatMap((m) => {
    const target = m[3] ?? '';
    if (!target.includes('{{') || WHOLE.test(target) || /^\{\{\s*shared\./.test(target)) return [];
    return /^https?:\/\/[^/?#{}@]+[/?#]/.test(target) ? [] : [m[2] ?? ''];
  });
}

/** Labels of links that some people won't get, as there is no other address to fall back on. */
export function linksWithoutFallback(text: string): string[] {
  return [...text.matchAll(LINK)].flatMap((m) => {
    const whole = WHOLE.exec(m[3] ?? '');
    return whole !== null && whole[2] === undefined && !(whole[1] ?? '').startsWith('shared.')
      ? [m[2] ?? '']
      : [];
  });
}
