/** Text cut into sentences; a line break always ends one. "£2.50" and web addresses stay whole. */
export function sentences(text: string): string[] {
  return text
    .split(/\r?\n/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) => s !== '');
}
