const DAY = 86_400_000;

/** Mondays to Fridays after `start`, up to and including `end` (below zero the other way round). */
export function workdaysBetween(start: string, end: string): number {
  const from = Date.parse(`${start}T00:00:00Z`);
  const to = Date.parse(`${end}T00:00:00Z`);
  if (to < from) return 0 - workdaysBetween(end, start); // 0 - 0 is 0, not -0
  const days = (to - from) / DAY;
  let count = Math.floor(days / 7) * 5;
  const weekday = new Date(from).getUTCDay();
  for (let i = 1; i <= days % 7; i++) {
    const d = (weekday + i) % 7;
    if (d !== 0 && d !== 6) count++;
  }
  return count;
}
