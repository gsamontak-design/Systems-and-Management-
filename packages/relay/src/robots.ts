/** Twin of robotAgent in core/src/inbound/robots.ts: programs that say what they are. */
const SCANNER =
  /barracuda|mimecast|proofpoint|messagelabs|symantec|trendmicro|forcepoint|urlscan|crawler|spider|headless|python-requests|python-urllib|go-http-client|^curl\/|^wget\/|bot[/;)]/i;

export function robotAgent(userAgent: string | null): 'privacy' | 'scanner' | null {
  const ua = (userAgent ?? '').trim();
  if (ua === 'Mozilla/5.0') return 'privacy';
  return SCANNER.test(ua) ? 'scanner' : null;
}
