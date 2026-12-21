import { z } from 'zod';
import { audit } from '../team/audit.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { rebaseRates } from '../revenue/currency.js';

/**
 * Business settings for one workspace. Marketing law (CAN-SPAM, GDPR/PECR, CASL) needs a
 * real sender name, a reply address and a postal address in every marketing email.
 */
export const settingsSchema = z
  .object({
    businessName: z.string().trim().min(1).max(200),
    fromName: z.string().trim().min(1).max(100),
    fromEmail: z.email(),
    replyTo: z.email().optional(),
    postalAddress: z.string().trim().min(5).max(500),
    /** Where opens, clicks and unsubscribes reach SAM, e.g. https://track.example.com. */
    publicBaseUrl: z.url({ protocol: /^https?$/ }).optional(),
    timezone: z.string().min(1).max(64).optional(),
    defaultCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    /** Most marketing emails to send per hour (protects the sender's reputation). */
    emailsPerHour: z.number().int().min(1).max(100_000).optional(),
    /** Most marketing emails one person gets in any 7 days. */
    emailsPerPersonPerWeek: z.number().int().min(1).max(50).optional(),
    /**
     * When the business answers customers (in `timezone`). Service targets only count these
     * hours. Days are 0 (Sunday) to 6 (Saturday); times are "09:00" style.
     */
    businessHours: z
      .object({
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/),
      })
      .strict()
      .refine((h) => h.start < h.end, 'business hours must end after they start')
      .optional(),
    /** Days the business is closed (holidays): no bookings, and no time counts on targets. */
    closedDays: z
      .array(z.object({ date: z.iso.date(), name: z.string().trim().min(1).max(100) }).strict())
      .max(100)
      .refine((l) => new Set(l.map((d) => d.date)).size === l.length, 'a date is listed twice')
      .optional(),
  })
  .strict();

export type Settings = z.infer<typeof settingsSchema>;

const KEY = 'settings';

/** The saved settings, or null if the business hasn't set them up yet. */
export function getSettings(ctx: Ctx): Settings | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? null : settingsSchema.parse(JSON.parse(row.value));
}

/**
 * Saves settings. Pass a partial object to change some fields of existing settings; null
 * empties an optional one.
 */
export function saveSettings(
  ctx: Ctx,
  input: { [K in keyof Settings]?: Settings[K] | null | undefined },
): Settings {
  const before = getSettings(ctx);
  const merged = Object.fromEntries(
    Object.entries({ ...(before ?? {}), ...input }).filter(([, v]) => v !== null),
  );
  const settings = parseInput(settingsSchema, merged, 'settings');
  // Exchange rates are relative to the home currency, so they follow it.
  rebaseRates(ctx, before?.defaultCurrency ?? 'USD', settings.defaultCurrency ?? 'USD');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(settings));
  audit(ctx, {
    action: 'settings.saved',
    summary: `Changed settings: ${Object.keys(input).sort().join(', ') || 'nothing'}`,
  });
  return settings;
}
