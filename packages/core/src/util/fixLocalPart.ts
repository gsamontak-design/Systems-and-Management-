const NEVER = new Set([',', ';', ':', '(', ')', '<', '>', '[', ']', '"', '\\']);

/** The part of an email before the @ without stray marks and dots, or null when it is fine. */
export function fixLocalPart(local: string): string | null {
  let result = '';
  for (const ch of local) if (!NEVER.has(ch)) result += ch;
  result = result.replace(/\.{2,}/g, '.');
  if (result.startsWith('.')) result = result.slice(1);
  if (result.endsWith('.')) result = result.slice(0, -1);
  return result === '' || result === local ? null : result;
}
