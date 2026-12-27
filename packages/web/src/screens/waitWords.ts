/** "25 minutes", "3 hours", "2 days". */
export function formatWait(minutes: number): string {
  const [n, word] =
    minutes < 90
      ? [minutes, 'minute']
      : minutes < 48 * 60
        ? [Math.round(minutes / 60), 'hour']
        : [Math.round(minutes / 1440), 'day'];
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

/** "7h 30m" */
export const hoursText = (minutes: number): string =>
  `${String(Math.floor(minutes / 60))}h ${String(minutes % 60).padStart(2, '0')}m`;

/** A day some days after another, both as YYYY-MM-DD. */
export const dayAfter = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** The Monday of its week. */
export const mondayOf = (day: string): string =>
  dayAfter(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
