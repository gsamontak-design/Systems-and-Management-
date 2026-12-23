/** Cuts a long text into pieces of at most `max` characters, between sentences where it can. */
export function splitText(text: string, max: number): string[] {
  const parts = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .flatMap((s) => (s.length <= max ? [s] : s.split(/\s+/)))
    // A word that is too long by itself is cut anywhere.
    .flatMap((s) =>
      Array.from({ length: Math.ceil(s.length / max) }, (_, i) => s.slice(i * max, (i + 1) * max)),
    );
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    if (current !== '' && current.length + 1 + part.length > max) {
      out.push(current);
      current = '';
    }
    current = current === '' ? part : `${current} ${part}`;
  }
  return current === '' ? out : [...out, current];
}
