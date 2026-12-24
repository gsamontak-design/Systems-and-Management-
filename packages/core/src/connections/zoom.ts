import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { getGathering, listGuests, markGuest } from '../marketing/gatherings.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import type { OutEvent, OutsidePlace, SeenEvent } from './calendars.js';
import {
  askOutside,
  outsideProblem,
  rowsOf,
  text,
  type OutsideAnswer,
  type OutsideDeps,
  type OutsideRequest,
} from './outsideCall.js';
import { ZOOM_KEY } from './videoLinks.js';
import { zoomMeetingOf } from './zoomLink.js';

/**
 * Zoom, through the business's own "Server-to-Server OAuth" app: a new meeting for each booking,
 * and who was there for an event.
 */
const zoomSchema = z
  .object({
    accountId: z.string().trim().min(5, 'paste the Account ID').max(100),
    clientId: z.string().trim().min(5, 'paste the Client ID').max(100),
    secret: z.string().trim().min(8, 'paste the Client secret').max(200),
  })
  .strict();
type ZoomKeys = z.output<typeof zoomSchema>;

const readKeys = (ctx: Ctx): ZoomKeys | null => {
  const saved = readSecret(ctx, ZOOM_KEY);
  return saved === null ? null : (JSON.parse(saved) as ZoomKeys);
};
const API = 'https://api.zoom.us/v2';

/** Opens Zoom: one key for a run, since it lasts an hour. */
function openZoom(keys: ZoomKeys, deps: OutsideDeps) {
  let token: string | null = null;
  return async (path: string, init: OutsideRequest = {}): Promise<OutsideAnswer> => {
    if (token === null) {
      const a = await askOutside(
        'Zoom',
        'https://zoom.us/oauth/token',
        {
          form: { grant_type: 'account_credentials', account_id: keys.accountId },
          headers: {
            Authorization: `Basic ${Buffer.from(`${keys.clientId}:${keys.secret}`).toString('base64')}`,
          },
        },
        deps,
      );
      token = text(a.body.access_token);
      if (a.status !== 200 || token === null) {
        throw new SamError(
          'CONFLICT',
          'Zoom does not accept these keys. Check all three, and that your app there is activated.',
        );
      }
    }
    const a = await askOutside('Zoom', `${API}${path}`, { ...init, token }, deps);
    if (a.body.code === 4711) {
      throw new SamError(
        'CONFLICT',
        'Your Zoom app may not do this yet. Open it in the Zoom App Marketplace, add the permissions listed in SAM under Bookings, and try again.',
      );
    }
    return a;
  };
}

export const zoomStatus = (ctx: Ctx) => ({ connected: readKeys(ctx) !== null });

export async function saveZoom(ctx: Ctx, input: unknown, deps: OutsideDeps = {}) {
  const keys = parseInput(zoomSchema, input, 'Zoom keys');
  const a = await openZoom(keys, deps)('/users/me/meetings?type=upcoming&page_size=1');
  if (a.status !== 200) throw outsideProblem('Zoom', a);
  saveSecret(ctx, ZOOM_KEY, JSON.stringify(keys));
  audit(ctx, {
    action: 'zoom.connected',
    objectType: 'zoom',
    objectId: 'zoom',
    summary: 'Connected Zoom',
  });
  return zoomStatus(ctx);
}

export function removeZoom(ctx: Ctx) {
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(ZOOM_KEY);
  ctx.db.prepare("UPDATE booking_pages SET video = NULL WHERE video = 'zoom'").run();
  audit(ctx, {
    action: 'zoom.disconnected',
    objectType: 'zoom',
    objectId: 'zoom',
    summary: 'Disconnected Zoom',
  });
  return zoomStatus(ctx);
}

const isZoom = (link: string | null) =>
  link !== null &&
  URL.canParse(link) &&
  new URL(link).protocol === 'https:' &&
  /(^|\.)zoom\.us$/.test(new URL(link).hostname);

/** Zoom as a place SAM puts its bookings, or null while it is not connected. */
export function zoomPlace(ctx: Ctx, deps: OutsideDeps): OutsidePlace | null {
  const keys = readKeys(ctx);
  if (keys === null) return null;
  const ask = openZoom(keys, deps);
  const mark = (e: OutEvent) => `Booked in SAM (${e.key})`;
  const body = (e: OutEvent) => ({
    topic: e.title.slice(0, 200),
    type: 2,
    start_time: `${e.start.slice(0, 19)}Z`,
    duration: Math.max(1, Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60_000)),
    agenda: mark(e),
  });
  const seen = (id: string, e: OutEvent, joinUrl: string | null): SeenEvent => ({
    id,
    uid: null,
    start: new Date(e.start),
    end: new Date(e.end),
    busy: true,
    joinUrl: isZoom(joinUrl) ? joinUrl : null,
  });
  return {
    create: async (e, tried) => {
      if (tried) {
        const a = await ask('/users/me/meetings?type=upcoming&page_size=300');
        if (a.status !== 200) throw outsideProblem('Zoom', a);
        const there = rowsOf(a.body.meetings).find((m) => m.agenda === mark(e));
        if (there !== undefined) return seen(String(there.id), e, text(there.join_url));
      }
      const a = await ask('/users/me/meetings', { json: body(e) });
      if (a.status !== 201) throw outsideProblem('Zoom', a);
      return seen(String(a.body.id), e, text(a.body.join_url));
    },
    update: async (id, e) => {
      const a = await ask(`/meetings/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        json: body(e),
      });
      if (a.status === 404) return null;
      if (a.status !== 204) throw outsideProblem('Zoom', a);
      return seen(id, e, null);
    },
    remove: async (id) => {
      const a = await ask(`/meetings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (a.status !== 204 && a.status !== 404) throw outsideProblem('Zoom', a);
    },
  };
}

export interface ZoomAttendance {
  /** Guests now marked as having come. */
  came: number;
  /** People in the meeting SAM could not tell apart, as they called themselves. */
  unknown: string[];
}

/**
 * Marks who came to an event from Zoom's own report. Only people Zoom gives an email address
 * for can be matched; nobody is marked as missed, because the report can leave people out.
 */
export async function takeZoomAttendance(
  ctx: Ctx,
  gatheringId: string,
  deps: OutsideDeps = {},
): Promise<ZoomAttendance> {
  const keys = readKeys(ctx);
  if (keys === null) throw new SamError('CONFLICT', 'Connect Zoom first, under Bookings.');
  const g = getGathering(ctx, gatheringId);
  const meeting = g.onlineUrl === null ? null : zoomMeetingOf(g.onlineUrl);
  if (meeting === null) {
    throw new SamError('VALIDATION', 'This event has no link to a Zoom meeting or webinar');
  }
  if (g.startsAt > ctx.now().toISOString()) {
    throw new SamError('CONFLICT', 'This event has not started yet');
  }
  const ask = openZoom(keys, deps);
  const there: { name: string; email: string | null }[] = [];
  let next = '';
  for (let i = 0; i < 40; i++) {
    const q = new URLSearchParams({
      page_size: '300',
      ...(next === '' ? {} : { next_page_token: next }),
    });
    const a = await ask(`/report/${meeting.kind}/${meeting.id}/participants?${q.toString()}`);
    if (a.status === 404) {
      throw new SamError(
        'CONFLICT',
        'Zoom has no report of this meeting yet. It comes some time after the end.',
      );
    }
    if (a.status !== 200) {
      const why = outsideProblem('Zoom', a).message;
      throw new SamError('CONFLICT', `${why}. Zoom gives this report with a paid plan only.`);
    }
    for (const p of rowsOf(a.body.participants)) {
      there.push({
        name: (text(p.name) ?? 'Someone without a name').slice(0, 100),
        email: text(p.user_email)?.toLowerCase() ?? null,
      });
    }
    next = text(a.body.next_page_token) ?? '';
    if (next === '') break;
  }
  const guests = new Map(
    listGuests(ctx, g.id).flatMap((x) => (x.email === null ? [] : [[x.email.toLowerCase(), x]])),
  );
  let came = 0;
  const unknown = new Set<string>();
  for (const p of there) {
    const guest = p.email === null ? undefined : guests.get(p.email);
    if (guest === undefined) unknown.add(p.name);
    else if (guest.status !== 'came') {
      markGuest(ctx, g.id, guest.contactId, 'came');
      guest.status = 'came';
      came += 1;
    }
  }
  return { came, unknown: [...unknown].slice(0, 100) };
}
