export const day = (iso: string) => iso.slice(0, 10);

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
/** "3 Dec 2026" */
export function longDay(iso: string): string {
  const [y = '', m = '', d = ''] = day(iso).split('-');
  return `${String(Number(d))} ${MONTHS[Number(m) - 1] ?? m} ${y}`;
}
