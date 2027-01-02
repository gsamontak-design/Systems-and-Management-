/** "3 hours", "2 days": how long somebody waits, said shortly (its twin for the screens is web/src/screens/waitWords.ts). */
export function formatWaited(minutes: number): string {
  const [n, unit] =
    minutes < 60
      ? [Math.max(1, Math.round(minutes)), 'minute']
      : minutes < 48 * 60
        ? [Math.round(minutes / 60), 'hour']
        : [Math.round(minutes / 1440), 'day'];
  return `${String(n)} ${unit}${n === 1 ? '' : 's'}`;
}
