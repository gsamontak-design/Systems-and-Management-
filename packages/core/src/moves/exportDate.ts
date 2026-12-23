/**
 * A date from another program's export file, read as UTC, or null when it is no real date.
 * Written year first, or the American way (month first) as Mailchimp and Salesforce do.
 */
export function exportDate(written: string): string | null {
  const text = written.trim();
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|\+00:?00)?)?$/.exec(
      text,
    );
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,? (\d{1,2}):(\d{2})(?: ?(AM|PM))?)?$/i.exec(text);
  const n = (v: string | undefined) => Number(v ?? '0');
  let parts: [number, number, number, number, number, number];
  if (iso !== null) {
    parts = [n(iso[1]), n(iso[2]), n(iso[3]), n(iso[4]), n(iso[5]), n(iso[6])];
  } else if (us !== null) {
    const half = us[6]?.toUpperCase();
    const hour = half === undefined ? n(us[4]) : (n(us[4]) % 12) + (half === 'PM' ? 12 : 0);
    parts = [n(us[3]), n(us[1]), n(us[2]), hour, n(us[5]), 0];
  } else {
    return null;
  }
  const [year, month, day, hour, minute, second] = parts;
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return at.getUTCMonth() === month - 1 && at.getUTCDate() === day ? at.toISOString() : null;
}
