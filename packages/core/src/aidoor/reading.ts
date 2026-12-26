import type { Ctx } from '../crm/context.js';
import { getSettings } from '../settings/settings.js';
import { bookingAddresses, doorAddresses, getAiDoor } from './door.js';

/**
 * What an AI assistant finds when it opens the public pages: SAM opens them the same way, without
 * running any script, and says what was there and what was not. Facts only; whether an AI service
 * shows or books a business is up to that service.
 */
export interface ReadingPoint {
  ok: boolean;
  says: string;
}
export interface Reading {
  pages: { title: string; address: string; points: ReadingPoint[] }[];
  /** What no assistant can read there, whatever the pages say. */
  hidden: string[];
}

const TIMEOUT_MS = 15_000;
const MOST = 1024 * 1024;

async function open(address: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(address, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: 'text/html' },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    return (await res.text()).slice(0, MOST);
  } catch {
    return null;
  }
}

/** Every kind of thing (`@type`) in the page's structured data. */
function kindsIn(html: string): Set<string> {
  const kinds = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object' && v !== null) {
      for (const [k, x] of Object.entries(v)) {
        if (k === '@type' && typeof x === 'string') kinds.add(x);
        else walk(x);
      }
    }
  };
  for (const [, block] of html.matchAll(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g,
  )) {
    try {
      walk(JSON.parse(block ?? ''));
    } catch {
      // Damaged data is no data: the missing kinds are reported.
    }
  }
  return kinds;
}

const CLOSED = 'The page did not open, so an assistant cannot read it either.';
const OLD =
  'It has no booking data for programs. Update your online relay to the newest version to add it.';

function seen(html: string): ReadingPoint[] {
  return /<meta name="robots" content="[^"]*noindex/i.test(html)
    ? [{ ok: false, says: 'The page asks search engines to leave it out.' }]
    : [{ ok: true, says: 'Nothing on the page asks search engines or assistants to stay away.' }];
}

/** Opens the facts page and the booking pages, and says what a program can read there. */
export async function readLikeAnAssistant(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<Reading> {
  const door = getAiDoor(ctx);
  const addresses = doorAddresses(ctx);
  const pages: Reading['pages'] = [];
  if (addresses !== null) {
    const html = door.on && door.facts ? await open(addresses.facts, fetchImpl) : null;
    const kinds = html === null ? new Set<string>() : kindsIn(html);
    pages.push({
      title: 'Your facts page',
      address: addresses.facts,
      points: !(door.on && door.facts)
        ? [
            {
              ok: false,
              says: 'It is closed. Open the front door and allow reading facts, if you want this.',
            },
          ]
        : html === null
          ? [{ ok: false, says: CLOSED }]
          : [
              ...seen(html),
              kinds.has('LocalBusiness')
                ? { ok: true, says: 'It says who you are in a form programs understand.' }
                : { ok: false, says: 'It has no business data for programs.' },
              kinds.has('ReserveAction')
                ? { ok: true, says: 'It says where to book.' }
                : {
                    ok: false,
                    says: 'It does not say where to book. That needs an open booking page, and “See free times and ask for a booking” allowed.',
                  },
            ],
    });
  }
  for (const b of bookingAddresses(ctx).slice(0, 10)) {
    const html = await open(b.address, fetchImpl);
    const times =
      html === null ? 0 : [...html.matchAll(/<input type="radio" name="start"/g)].length;
    const kinds = html === null ? new Set<string>() : kindsIn(html);
    pages.push({
      title: b.title,
      address: b.address,
      points:
        html === null
          ? [{ ok: false, says: CLOSED }]
          : [
              ...seen(html),
              times === 0
                ? { ok: false, says: 'It shows no free times right now.' }
                : {
                    ok: true,
                    says: `${times === 1 ? '1 free time is' : `${String(times)} free times are`} readable as plain text, without running anything.`,
                  },
              kinds.has('ReserveAction')
                ? {
                    ok: true,
                    says: 'It says what can be booked, and where, in a form programs understand.',
                  }
                : times === 0 && kinds.has('Service')
                  ? {
                      ok: false,
                      says: 'It says what can be booked, but not where until a time is free.',
                    }
                  : { ok: false, says: OLD },
            ],
    });
  }
  return {
    pages,
    hidden: [
      'Your customers, and who booked what',
      'Prices of what can be booked',
      ...(door.hours && getSettings(ctx)?.businessHours !== undefined
        ? []
        : ['Your opening hours']),
      ...(door.address ? [] : ['Your address, unless you wrote it on a booking page']),
      ...(door.prices ? [] : ['Your product prices']),
    ],
  };
}
