/** Every web address in a text, with its place counted in UTF-8 bytes (as Bluesky wants it). */
export function linkSpans(text: string): { url: string; start: number; end: number }[] {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  return [...text.matchAll(/https?:\/\/[^\s]+/g)].flatMap((m) => {
    const url = m[0].replace(/[.,;:!?)\]}"']+$/, '');
    if (!/^https?:\/\/./.test(url)) return [];
    const start = bytes(text.slice(0, m.index));
    return [{ url, start, end: start + bytes(url) }];
  });
}
