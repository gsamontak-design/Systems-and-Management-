import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { readSecret } from '../security/secretBox.js';
import { CALENDAR_KEY } from './ownAccounts.js';

/** Which services can make a video link for a booking now. */
export interface VideoChoices {
  /** What the connected calendar makes, or null when it makes none. */
  calendar: 'Google Meet' | 'Microsoft Teams' | null;
  zoom: boolean;
}

export const ZOOM_KEY = 'zoom_account';

export function videoChoices(ctx: Ctx): VideoChoices {
  const saved = readSecret(ctx, CALENDAR_KEY);
  const c = saved === null ? null : (JSON.parse(saved) as { kind: string; personal?: boolean });
  return {
    calendar:
      c?.kind === 'google'
        ? 'Google Meet'
        : c?.kind === 'microsoft' && c.personal !== true
          ? 'Microsoft Teams'
          : null,
    zoom: readSecret(ctx, ZOOM_KEY) !== null,
  };
}

/** Refuses a kind of video link nothing can make yet. */
export function needVideo(ctx: Ctx, video: 'calendar' | 'zoom' | null | undefined): void {
  if (video == null) return;
  const can = videoChoices(ctx);
  if (video === 'zoom' ? can.zoom : can.calendar !== null) return;
  throw new SamError(
    'CONFLICT',
    video === 'zoom'
      ? 'Connect Zoom first, under Bookings.'
      : 'Connect a Google calendar, or one of Microsoft 365 for work, first, under Bookings.',
  );
}
