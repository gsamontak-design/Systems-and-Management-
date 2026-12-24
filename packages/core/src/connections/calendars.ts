import { createHash } from 'node:crypto';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { publicFetch } from '../security/publicFetch.js';
import { calendarBlocks, calendarEvent, zonedTime } from '../service/calendar.js';
import { readBytes } from '../workflows/webRequest.js';
import { mayFollowTo } from './calendarHost.js';
import { ownAccessToken } from './ownAccounts.js';
import {
  askOutside,
  outsideProblem,
  row,
  rowsOf,
  text,
  type OutsideAnswer,
  type OutsideDeps,
  type OutsideRequest,
  type Row,
} from './outsideCall.js';

/** What SAM wants to be in a calendar (or in Zoom). */
export interface OutEvent {
  /** Stays the same for every try, so an event is never made twice. */
  key: string;
  title: string;
  notes: string | null;
  place: string | null;
  start: string;
  end: string;
  /** Make a video link with it. */
  video: boolean;
}
/** What is there. */
export interface SeenEvent {
  id: string;
  uid: string | null;
  start: Date;
  end: Date;
  busy: boolean;
  joinUrl: string | null;
}
export interface OutsidePlace {
  create: (e: OutEvent, tried: boolean) => Promise<SeenEvent>;
  /** Null when it is not there any more. */
  update: (id: string, e: OutEvent) => Promise<SeenEvent | null>;
  remove: (id: string) => Promise<void>;
}
export interface OutsideCalendar extends OutsidePlace {
  list: (from: Date, to: Date) => Promise<SeenEvent[]>;
  get: (id: string) => Promise<SeenEvent | null>;
}
export interface CalendarName {
  id: string;
  name: string;
}

const seen = (id: string, e: OutEvent, uid: string | null, joinUrl: string | null): SeenEvent => ({
  id,
  uid,
  start: new Date(e.start),
  end: new Date(e.end),
  busy: true,
  joinUrl,
});
const gone = (a: OutsideAnswer) => a.status === 404 || a.status === 410;
/** Only a link to the service itself is ever shown to customers. */
const linkOn = (v: unknown, hosts: readonly string[]): string | null => {
  const link = text(v);
  if (link === null || link.length > 2000 || !URL.canParse(link)) return null;
  const { protocol, hostname } = new URL(link);
  return protocol === 'https:' && hosts.some((h) => hostname === h || hostname.endsWith(`.${h}`))
    ? link
    : null;
};
/** A date without a time is a day in the business's own time zone. */
const dayStart = (date: string, zone: string) => {
  const [y = 0, m = 1, d = 1] = date.slice(0, 10).split('-').map(Number);
  return zonedTime({ y, m, d, h: 0, mi: 0 }, zone);
};
const isReal = (e: SeenEvent) => !Number.isNaN(e.start.getTime()) && !Number.isNaN(e.end.getTime());
const MOST_PAGES = 20;

/* ------------------------------------------------------------------ Google */

const GOOGLE = 'https://www.googleapis.com/calendar/v3';
const MEET = ['meet.google.com'];

export function googleCalendar(
  ctx: Ctx,
  account: { accountId: string; calendarId: string },
  zone: string,
  deps: OutsideDeps,
): OutsideCalendar & { calendars: () => Promise<CalendarName[]> } {
  const ask = async (path: string, init: OutsideRequest = {}) =>
    askOutside(
      'Google',
      `${GOOGLE}${path}`,
      { ...init, token: await ownAccessToken(ctx, account.accountId, 'calendar', deps) },
      deps,
    );
  const events = `/calendars/${encodeURIComponent(account.calendarId)}/events`;
  const how = 'conferenceDataVersion=1&sendUpdates=none';
  const time = (v: unknown) => {
    const t = row(v);
    return text(t.dateTime) === null
      ? dayStart(text(t.date) ?? '', zone)
      : new Date(text(t.dateTime) ?? '');
  };
  const from = (e: Row): SeenEvent => ({
    id: text(e.id) ?? '',
    uid: text(e.iCalUID),
    start: time(e.start),
    end: time(e.end),
    busy:
      e.transparency !== 'transparent' &&
      e.eventType !== 'workingLocation' &&
      !rowsOf(e.attendees).some((a) => a.self === true && a.responseStatus === 'declined'),
    joinUrl: linkOn(e.hangoutLink, MEET),
  });
  // Google takes an id of letters a-v and digits, so the same try can't make two.
  const idOf = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 40);
  const body = (e: OutEvent) => ({
    summary: e.title,
    description: e.notes ?? '',
    location: e.place ?? '',
    start: { dateTime: e.start },
    end: { dateTime: e.end },
    status: 'confirmed',
  });
  const meeting = (e: OutEvent) =>
    e.video
      ? {
          conferenceData: {
            createRequest: {
              requestId: e.key,
              conferenceSolutionKey: { type: 'hangoutsMeet' },
            },
          },
        }
      : {};
  const patch = async (id: string, e: object): Promise<SeenEvent | null> => {
    const a = await ask(`${events}/${encodeURIComponent(id)}?${how}`, { method: 'PATCH', json: e });
    if (gone(a)) return null;
    if (a.status !== 200) throw outsideProblem('Google', a);
    return from(a.body);
  };
  return {
    calendars: async () => {
      const a = await ask('/users/me/calendarList?minAccessRole=writer&maxResults=250');
      if (a.status !== 200) throw outsideProblem('Google', a);
      return rowsOf(a.body.items).flatMap((c) => {
        const id = text(c.id);
        return id === null ? [] : [{ id, name: text(c.summaryOverride) ?? text(c.summary) ?? id }];
      });
    },
    list: async (start, end) => {
      const out: SeenEvent[] = [];
      let page = '';
      for (let i = 0; i < MOST_PAGES; i++) {
        const q = new URLSearchParams({
          singleEvents: 'true',
          maxResults: '2500',
          timeMin: start.toISOString(),
          timeMax: end.toISOString(),
          ...(page === '' ? {} : { pageToken: page }),
        });
        const a = await ask(`${events}?${q.toString()}`);
        if (a.status !== 200) throw outsideProblem('Google', a);
        out.push(
          ...rowsOf(a.body.items)
            .filter((e) => e.status !== 'cancelled')
            .map(from),
        );
        page = text(a.body.nextPageToken) ?? '';
        if (page === '') break;
      }
      return out.filter(isReal);
    },
    get: async (id) => {
      const a = await ask(`${events}/${encodeURIComponent(id)}`);
      if (gone(a)) return null;
      if (a.status !== 200) throw outsideProblem('Google', a);
      return a.body.status === 'cancelled' ? null : from(a.body);
    },
    create: async (e) => {
      const id = idOf(e.key);
      const a = await ask(`${events}?${how}`, { json: { id, ...body(e), ...meeting(e) } });
      if (a.status === 200) return from(a.body);
      if (a.status !== 409) throw outsideProblem('Google', a);
      // It arrived the last time, but the answer did not.
      const made = await patch(id, body(e));
      if (made === null) throw new SamError('CONFLICT', 'Google lost the event. SAM tries again.');
      return made;
    },
    update: (id, e) => patch(id, body(e)),
    remove: async (id) => {
      const a = await ask(`${events}/${encodeURIComponent(id)}?sendUpdates=none`, {
        method: 'DELETE',
      });
      if (a.status !== 204 && a.status !== 200 && !gone(a)) throw outsideProblem('Google', a);
    },
  };
}

/* ------------------------------------------------------------------ Microsoft */

const GRAPH = 'https://graph.microsoft.com/v1.0/me';
const TEAMS = ['teams.microsoft.com', 'teams.live.com', 'teams.cloud.microsoft'];
/** SAM's own mark on its events, so one whose answer got lost is found again. */
const MARK = 'String {6a0c2f0e-3c1b-4c0e-9a57-1d5f8f1f7b52} Name SAM';
const FIELDS = '$select=id,iCalUId,start,end,isAllDay,showAs,isCancelled,onlineMeeting';

export function microsoftCalendar(
  ctx: Ctx,
  account: { accountId: string; calendarId: string },
  zone: string,
  deps: OutsideDeps,
): OutsideCalendar & { calendars: () => Promise<CalendarName[]> } {
  const askUrl = async (url: string, init: OutsideRequest = {}) =>
    askOutside(
      'Microsoft',
      url,
      {
        ...init,
        headers: { Prefer: 'IdType="ImmutableId", outlook.timezone="UTC"' },
        token: await ownAccessToken(ctx, account.accountId, 'calendar', deps),
      },
      deps,
    );
  const ask = (path: string, init?: OutsideRequest) => askUrl(`${GRAPH}${path}`, init);
  const calendar = `/calendars/${encodeURIComponent(account.calendarId)}`;
  const from = (e: Row): SeenEvent => {
    const time = (v: unknown) => {
      const t = text(row(v).dateTime) ?? '';
      return e.isAllDay === true ? dayStart(t, zone) : new Date(`${t.slice(0, 19)}Z`);
    };
    return {
      id: text(e.id) ?? '',
      uid: text(e.iCalUId),
      start: time(e.start),
      end: time(e.end),
      busy: e.showAs !== 'free' && e.showAs !== 'workingElsewhere',
      joinUrl: linkOn(row(e.onlineMeeting).joinUrl, TEAMS),
    };
  };
  const body = (e: OutEvent) => ({
    subject: e.title,
    location: { displayName: e.place ?? '' },
    start: { dateTime: e.start.slice(0, 19), timeZone: 'UTC' },
    end: { dateTime: e.end.slice(0, 19), timeZone: 'UTC' },
  });
  const notes = (e: OutEvent) => ({ body: { contentType: 'text', content: e.notes ?? '' } });
  return {
    calendars: async () => {
      const a = await ask('/calendars?$select=id,name,canEdit&$top=100');
      if (a.status !== 200) throw outsideProblem('Microsoft', a);
      return rowsOf(a.body.value).flatMap((c) => {
        const id = text(c.id);
        return id === null || c.canEdit !== true ? [] : [{ id, name: text(c.name) ?? 'Calendar' }];
      });
    },
    list: async (start, end) => {
      const out: SeenEvent[] = [];
      let next: string | null =
        `${GRAPH}${calendar}/calendarView?startDateTime=${start.toISOString()}&endDateTime=${end.toISOString()}&$top=500&${FIELDS}`;
      for (let i = 0; i < MOST_PAGES && next !== null; i++) {
        const a: OutsideAnswer = await askUrl(next);
        if (a.status !== 200) throw outsideProblem('Microsoft', a);
        out.push(
          ...rowsOf(a.body.value)
            .filter((e) => e.isCancelled !== true)
            .map(from),
        );
        next = text(a.body['@odata.nextLink']);
      }
      return out.filter(isReal);
    },
    get: async (id) => {
      const a = await ask(`/events/${encodeURIComponent(id)}?${FIELDS}`);
      if (gone(a)) return null;
      if (a.status !== 200) throw outsideProblem('Microsoft', a);
      return a.body.isCancelled === true ? null : from(a.body);
    },
    create: async (e, tried) => {
      if (tried) {
        const filter = `singleValueExtendedProperties/Any(ep: ep/id eq '${MARK}' and ep/value eq '${e.key}')`;
        const a = await ask(`${calendar}/events?$filter=${encodeURIComponent(filter)}&${FIELDS}`);
        if (a.status !== 200) throw outsideProblem('Microsoft', a);
        const [there] = rowsOf(a.body.value);
        if (there !== undefined) return from(there);
      }
      const a = await ask(`${calendar}/events`, {
        json: {
          ...body(e),
          ...notes(e),
          transactionId: e.key,
          singleValueExtendedProperties: [{ id: MARK, value: e.key }],
          ...(e.video ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } : {}),
        },
      });
      if (a.status !== 201 && a.status !== 200) throw outsideProblem('Microsoft', a);
      return from(a.body);
    },
    update: async (id, e) => {
      const a = await ask(`/events/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        // The text of a Teams meeting holds its way in: writing over it would break the link.
        json: { ...body(e), ...(e.video ? {} : notes(e)) },
      });
      if (gone(a)) return null;
      if (a.status !== 200) throw outsideProblem('Microsoft', a);
      return from(a.body);
    },
    remove: async (id) => {
      const a = await ask(`/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (a.status !== 204 && !gone(a)) throw outsideProblem('Microsoft', a);
    },
  };
}

/* ------------------------------------------------------------------ CalDAV: iCloud and others */

export interface CalDavAccount {
  server: string;
  user: string;
  password: string;
  /** The calendar's own address. */
  calendarId: string;
}
const MAX_XML = 10 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

const unescape = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t: string) => t.replaceAll('&', '&amp;'))
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) =>
      String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)),
    )
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
/** What is inside each <name> in the XML, whatever prefix the server uses. */
const inside = (xml: string, name: string): string[] =>
  [
    ...xml.matchAll(
      new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, 'g'),
    ),
  ].map((m) => m[1] ?? '');
const hrefIn = (xml: string, name: string): string | null => {
  const [first] = inside(xml, name);
  const [href] = first === undefined ? [] : inside(first, 'href');
  return href === undefined ? null : unescape(href).trim();
};

export function calDavCalendar(
  ctx: Ctx,
  account: CalDavAccount,
  zone: string,
  deps: OutsideDeps,
): OutsideCalendar & { calendars: () => Promise<CalendarName[]> } {
  const base = new URL(account.server);

  async function ask(address: URL, method: string, body?: string, depth?: string) {
    let url = address;
    for (let hop = 0; hop < 5; hop++) {
      if (url.protocol !== 'https:' || !mayFollowTo(base.hostname, url.hostname)) {
        throw new SamError(
          'CONFLICT',
          `The calendar sent SAM to another server (${url.hostname}), so SAM stopped there.`,
        );
      }
      let res: Response;
      try {
        res = await publicFetch(
          url,
          {
            method,
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: {
              Authorization: `Basic ${Buffer.from(`${account.user}:${account.password}`).toString('base64')}`,
              'User-Agent': 'SAM',
              ...(depth === undefined ? {} : { Depth: depth }),
              ...(body === undefined
                ? {}
                : {
                    'Content-Type':
                      method === 'PUT'
                        ? 'text/calendar; charset=utf-8'
                        : 'application/xml; charset=utf-8',
                  }),
            },
            ...(body === undefined ? {} : { body }),
          },
          deps.fetch === undefined
            ? {}
            : // Tests: no real name is looked up either.
              { fetch: deps.fetch, lookup: () => Promise.resolve(['17.0.0.1']) },
        );
      } catch (cause) {
        if (cause instanceof SamError) throw cause;
        throw new SamError('CONFLICT', `${url.hostname} could not be reached.`, { cause });
      }
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (next !== null) {
        await res.body?.cancel();
        url = new URL(next, url);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw new SamError(
          'CONFLICT',
          'The calendar refused the sign-in. iCloud needs an app-specific password, from account.apple.com > Sign-In and Security.',
        );
      }
      const bytes = await readBytes(res, MAX_XML + 1);
      if (bytes.length > MAX_XML) throw new SamError('CONFLICT', 'The calendar is too big');
      return { status: res.status, xml: bytes.toString('utf8'), url };
    }
    throw new SamError('CONFLICT', 'The calendar keeps sending SAM to another address');
  }
  const wrong = (status: number) =>
    new SamError('CONFLICT', `The calendar answered ${String(status)}`);
  const props = (inner: string) =>
    `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${inner}</d:prop></d:propfind>`;
  const own = new URL(account.calendarId === '' ? base : account.calendarId, base);
  const blocks = (ics: string, from = new Date(0), to = new Date(8.64e15)) =>
    calendarBlocks(ics, from, to, zone);
  const put = async (url: URL, e: OutEvent): Promise<SeenEvent> => {
    const uid = `${e.key}@sam`;
    const a = await ask(
      url,
      'PUT',
      calendarEvent({
        uid,
        start: new Date(e.start),
        end: new Date(e.end),
        summary: e.title,
        ...(e.notes === null ? {} : { description: e.notes }),
        ...(e.place === null ? {} : { location: e.place }),
        stamp: ctx.now(),
      }),
    );
    if (a.status < 200 || a.status > 204) throw wrong(a.status);
    return seen(url.href, e, uid, null);
  };
  const get = async (id: string): Promise<SeenEvent | null> => {
    const a = await ask(new URL(id), 'GET');
    if (a.status === 404 || a.status === 410) return null;
    if (a.status !== 200) throw wrong(a.status);
    const [b] = blocks(a.xml);
    return b === undefined
      ? null
      : { id, uid: b.uid, start: b.start, end: b.end, busy: !b.free, joinUrl: null };
  };
  return {
    calendars: async () => {
      const who = props('<d:current-user-principal/>');
      let a = await ask(base, 'PROPFIND', who, '0');
      let principal = hrefIn(a.xml, 'current-user-principal');
      if (principal === null) {
        a = await ask(new URL('/.well-known/caldav', base), 'PROPFIND', who, '0');
        principal = hrefIn(a.xml, 'current-user-principal');
      }
      if (principal === null) {
        throw new SamError('CONFLICT', 'There is no calendar (CalDAV) at that address');
      }
      const b = await ask(
        new URL(principal, a.url),
        'PROPFIND',
        props('<c:calendar-home-set/>'),
        '0',
      );
      const home = hrefIn(b.xml, 'calendar-home-set');
      if (home === null) throw new SamError('CONFLICT', 'That account has no calendars');
      const c = await ask(
        new URL(home, b.url),
        'PROPFIND',
        props('<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>'),
        '1',
      );
      return inside(c.xml, 'response').flatMap((r) => {
        const [href] = inside(r, 'href');
        const kind = inside(r, 'resourcetype')[0] ?? '';
        const parts = inside(r, 'supported-calendar-component-set')[0];
        if (href === undefined || !/<(?:[\w.-]+:)?calendar(?:\s[^>]*)?\/?>/.test(kind)) return [];
        // Reminders are lists of their own there, not calendars.
        if (parts !== undefined && !parts.includes('VEVENT')) return [];
        const id = new URL(unescape(href).trim(), c.url).href;
        const name = unescape(inside(r, 'displayname')[0] ?? '').trim();
        return [{ id, name: name === '' ? 'Calendar' : name }];
      });
    },
    list: async (from, to) => {
      const stamp = (d: Date) => `${d.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
      const a = await ask(
        own,
        'REPORT',
        `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${stamp(from)}" end="${stamp(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
        '1',
      );
      if (a.status !== 207) throw wrong(a.status);
      return inside(a.xml, 'response').flatMap((r) => {
        const [href = ''] = inside(r, 'href');
        const id = new URL(unescape(href).trim(), a.url).href;
        return blocks(unescape(inside(r, 'calendar-data')[0] ?? ''), from, to).map((b) => ({
          id,
          uid: b.uid,
          start: b.start,
          end: b.end,
          busy: !b.free,
          joinUrl: null,
        }));
      });
    },
    get,
    // The address comes from the key, so writing it again changes the same event.
    create: (e) => put(new URL(`${encodeURIComponent(e.key)}.ics`, own), e),
    update: async (id, e) => ((await get(id)) === null ? null : put(new URL(id), e)),
    remove: async (id) => {
      const a = await ask(new URL(id), 'DELETE');
      if (a.status > 204 && a.status !== 404 && a.status !== 410) throw wrong(a.status);
    },
  };
}
