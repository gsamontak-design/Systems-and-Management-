/** The meeting or webinar a Zoom link is for, or null for any other link. */
export function zoomMeetingOf(link: string): { kind: 'meetings' | 'webinars'; id: string } | null {
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:') return null;
    if (url.hostname !== 'zoom.us' && !url.hostname.endsWith('.zoom.us')) return null;
    const match = /^\/(j|w)\/(\d{9,12})\/?$/.exec(url.pathname);
    if (match === null) return null;
    return { kind: match[1] === 'j' ? 'meetings' : 'webinars', id: match[2] ?? '' };
  } catch {
    return null;
  }
}
