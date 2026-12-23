import type { HelpArticle } from './store.js';

/** Twin of withinTypos in packages/core/src/util/typos.ts. */
export function withinTypos(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      row[j] = Math.min(
        (last[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (last[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        swapped ? (before[j - 2] ?? 0) + 1 : Infinity,
      );
    }
    before = last;
    last = row;
  }
  return (last[b.length] ?? 0) <= max;
}

const LETTERS = /[\p{L}\p{N}]+/gu;

/** The typed words, each put right when no article has it but one has a word very like it. */
export function putRight(articles: HelpArticle[], typed: string[]): string[] {
  const known = [
    ...new Set(articles.flatMap((a) => `${a.title} ${a.text}`.toLowerCase().match(LETTERS) ?? [])),
  ];
  return typed.map((w) =>
    w.length < 4 || known.some((k) => k.includes(w))
      ? w
      : (known.find((k) => withinTypos(w, k, w.length < 8 ? 1 : 2)) ?? w),
  );
}

/** The language of the page: the one in the address, else the first the browser asks for. */
export function pickLanguage(request: Request, offered: string[], main: string): string {
  const asked = new URL(request.url).searchParams.get('lang');
  const wants = [asked ?? '', ...(request.headers.get('accept-language') ?? '').split(',')];
  for (const w of wants) {
    const code = w.trim().slice(0, 2).toLowerCase();
    if (code === main || offered.includes(code)) return code;
  }
  return main;
}

/** "es" becomes "español", as its readers know it. */
export const ownName = (code: string): string =>
  new Intl.DisplayNames(code, { type: 'language' }).of(code) ?? code;
