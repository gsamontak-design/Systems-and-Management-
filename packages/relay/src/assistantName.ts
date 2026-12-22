/** The name a program gives itself, made safe to show to a person. */
export function assistantName(raw: unknown): string {
  if (typeof raw !== 'string') return 'No name given';
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}<>\s]+/gu, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return cleaned === '' ? 'No name given' : cleaned;
}
