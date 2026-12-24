/** The first time of day in what someone said, such as "3 pm" or "14:45", or null. */
export function spokenClock(text: string): { h: number; mi: number } | null {
  const m = /\b(\d{1,2})(?::([0-5]\d))?\s?([ap])\.?m\b|\b([01]?\d|2[0-3]):([0-5]\d)\b/i.exec(text);
  if (m === null) return null;
  if (m[3] === undefined) return { h: Number(m[4]), mi: Number(m[5]) };
  const hour = Number(m[1]);
  if (hour < 1 || hour > 12) return null;
  return { h: (hour % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0), mi: Number(m[2] ?? 0) };
}
