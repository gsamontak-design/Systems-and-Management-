import { json, type Handler, type World } from './fakeOutsideWorld.js';

/** Calendars and Zoom inside the pretend outside world, holding their events in memory. */
type Json = Record<string, unknown>;
export interface Kept extends Json {
  id: string;
}
const parse = (body: string) => JSON.parse(body) as Json;

export function googleFake(world: World) {
  const events = new Map<string, Json>();
  const fake = { events, loseAnswer: false, lateLink: false };
  const link = (e: Json) => ({
    ...e,
    ...(e.asked === true && !fake.lateLink ? { hangoutLink: 'https://meet.google.com/abc' } : {}),
  });
  const handler: Handler = (url, { method, body }) => {
    if (url.host !== 'www.googleapis.com' || !url.pathname.startsWith('/calendar/v3')) return;
    if (url.pathname.endsWith('/calendarList')) {
      return json({ items: [{ id: 'work@x', summary: 'Work' }, { summary: 'no id' }] });
    }
    const id = /\/events\/(.+)$/.exec(url.pathname)?.[1];
    if (id === undefined && method === 'POST') {
      const e = parse(body);
      const key = String(e.id);
      if (events.has(key)) return json({ error: { message: 'exists' } }, 409);
      events.set(key, {
        ...e,
        iCalUID: `${key}@google.com`,
        asked: e.conferenceData !== undefined,
      });
      if (fake.loseAnswer) return json({ error: { message: 'Backend Error' } }, 503);
      return json(link(events.get(key) ?? {}));
    }
    if (id === undefined) {
      const all = [...events.values()].map(link);
      // Two pages, so following them is tried as well.
      return url.searchParams.has('pageToken')
        ? json({ items: all.slice(1) })
        : json({ items: all.slice(0, 1), ...(all.length > 1 ? { nextPageToken: 'more' } : {}) });
    }
    const e = events.get(id);
    if (e === undefined) return json({}, 404);
    if (method === 'DELETE') {
      if (e.status === 'cancelled') return json({}, 410);
      events.set(id, { ...e, status: 'cancelled' });
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') events.set(id, { ...e, ...parse(body) });
    return json(link(events.get(id) ?? {}));
  };
  world.handlers.push(handler);
  return fake;
}

export function microsoftFake(world: World) {
  const events = new Map<string, Json>();
  const fake = { events, loseAnswer: false };
  let n = 0;
  world.handlers.push((url, { method, body }) => {
    if (url.host !== 'graph.microsoft.com' || !/\/me\/(calendars|events)/.test(url.pathname))
      return;
    if (url.pathname.endsWith('/me/calendars')) {
      return json({
        value: [
          { id: 'cal/1', name: 'Calendar', canEdit: true },
          { id: 'cal2', name: 'Holidays', canEdit: false },
        ],
      });
    }
    if (url.pathname.endsWith('/calendarView')) {
      const all = [...events.values()];
      return url.searchParams.has('$skip')
        ? json({ value: all.slice(1) })
        : json({
            value: all.slice(0, 1),
            ...(all.length > 1 ? { '@odata.nextLink': `${url.href}&$skip=1` } : {}),
          });
    }
    const id = /\/me\/events\/(.+)$/.exec(url.pathname)?.[1];
    if (id === undefined) {
      if (method === 'GET') {
        const asked = /ep\/value eq '([^']+)'/.exec(url.searchParams.get('$filter') ?? '')?.[1];
        return json({ value: [...events.values()].filter((e) => e.transactionId === asked) });
      }
      const e = parse(body);
      const key = `ms${String((n += 1))}`;
      events.set(key, {
        ...e,
        id: key,
        iCalUId: `uid-${key}`,
        ...(e.isOnlineMeeting === true
          ? { onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/1' } }
          : {}),
      });
      return fake.loseAnswer ? json({}, 504) : json(events.get(key), 201);
    }
    const e = events.get(id);
    if (e === undefined) return json({ error: { message: 'gone' } }, 404);
    if (method === 'DELETE') {
      events.delete(id);
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') events.set(id, { ...e, ...parse(body) });
    return json(events.get(id));
  });
  return fake;
}

export const CLOUD = {
  kind: 'caldav',
  server: 'caldav.icloud.com',
  user: 'ann@icloud.com',
  password: 'abcd-efgh',
};
export function calDavFake(world: World) {
  const events = new Map<string, string>();
  const fake = { events, sendTo: 'https://p12-caldav.icloud.com', principal: true, home: true };
  const xml = (body: string) =>
    new Response(`<?xml version="1.0"?><multistatus xmlns="DAV:">${body}</multistatus>`, {
      status: 207,
    });
  world.handlers.push((url, { method, headers, body }) => {
    if (!url.host.endsWith('icloud.com') && !fake.sendTo.includes(url.host)) return;
    const pass = Buffer.from(`${CLOUD.user}:${CLOUD.password}`).toString('base64');
    if (headers.get('authorization') !== `Basic ${pass}`) return new Response('', { status: 401 });
    if (method === 'PROPFIND') {
      if (body.includes('current-user-principal')) {
        if (url.pathname === '/' || !fake.principal) return xml('');
        return xml(
          '<response><href>/</href><current-user-principal><href>/123/principal/</href></current-user-principal></response>',
        );
      }
      if (body.includes('calendar-home-set')) {
        return xml(
          fake.home
            ? `<c:calendar-home-set xmlns:c="x"><href xmlns="DAV:">${fake.sendTo}/123/calendars/</href></c:calendar-home-set>`
            : '',
        );
      }
      return xml(
        `<response><href>/123/calendars/</href><resourcetype><collection/></resourcetype></response>
         <response><href>/123/calendars/home/</href><displayname>Home &amp; work</displayname><resourcetype><collection/><c:calendar xmlns:c="x"/></resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></response>
         <response><href>/123/calendars/tasks/</href><displayname>Reminders</displayname><resourcetype><c:calendar/></resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></response>`,
      );
    }
    if (method === 'REPORT') {
      return xml(
        [...events]
          .map(
            ([path, ics]) =>
              `<response><href>${path}</href><propstat><prop><c:calendar-data>${ics
                .replaceAll('&', '&amp;')
                .replaceAll('<', '&lt;')}</c:calendar-data></prop></propstat></response>`,
          )
          .join(''),
      );
    }
    const there = events.get(url.pathname);
    if (method === 'PUT') {
      events.set(url.pathname, body);
      return new Response(null, { status: there === undefined ? 201 : 204 });
    }
    if (there === undefined) return new Response('', { status: 404 });
    if (method === 'DELETE') {
      events.delete(url.pathname);
      return new Response(null, { status: 204 });
    }
    return new Response(there);
  });
  return fake;
}

export const ZOOM = { accountId: 'acc-12345', clientId: 'cli-12345', secret: 'sec-123456' };
export function zoomFake(world: World) {
  const meetings = new Map<string, Json>();
  const fake = {
    meetings,
    loseAnswer: false,
    refuse: null as Json | null,
    people: [] as Json[],
    noReport: 0,
    link: 'https://us02web.zoom.us/j/',
  };
  let n = 81234567890;
  world.handlers.push((url, { method, headers, body }) => {
    if (url.host === 'zoom.us') {
      const pass = Buffer.from(`${ZOOM.clientId}:${ZOOM.secret}`).toString('base64');
      return headers.get('authorization') === `Basic ${pass}`
        ? json({ access_token: 'zoom-key' })
        : json({ reason: 'Invalid client_id or client_secret' }, 400);
    }
    if (url.host !== 'api.zoom.us') return;
    if (fake.refuse !== null) return json(fake.refuse, 400);
    if (url.pathname.startsWith('/v2/report/')) {
      if (fake.noReport !== 0) return json({ message: 'Only for paid accounts' }, fake.noReport);
      return url.searchParams.has('next_page_token')
        ? json({ participants: fake.people.slice(1) })
        : json({ participants: fake.people.slice(0, 1), next_page_token: 'more' });
    }
    if (url.pathname === '/v2/users/me/meetings') {
      if (method === 'GET') return json({ meetings: [...meetings.values()] });
      const id = (n += 1);
      meetings.set(String(id), { ...parse(body), id, join_url: `${fake.link}${String(id)}` });
      return fake.loseAnswer ? json({}, 500) : json(meetings.get(String(id)), 201);
    }
    const id = url.pathname.split('/').at(-1) ?? '';
    const m = meetings.get(id);
    if (m === undefined) return json({ code: 3001, message: 'Meeting does not exist' }, 404);
    if (method === 'DELETE') meetings.delete(id);
    else meetings.set(id, { ...m, ...parse(body) });
    return new Response(null, { status: 204 });
  });
  return fake;
}
