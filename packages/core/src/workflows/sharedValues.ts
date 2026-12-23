import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { looksSecret } from '../util/secretText.js';
import { liveDefinitions } from './uses.js';

/**
 * Shared values: texts such as a phone number or a price that are written once and used in
 * any automation, email or snippet as {{shared.<name>}}. They end up in messages and the
 * whole team can read them, so anything that looks like a key or password is refused.
 */
export interface SharedValue {
  name: string;
  value: string;
  updatedAt: string;
}

const MAX_VALUES = 200;

const input = z
  .object({
    /** "Opening hours" becomes "opening_hours". */
    name: z
      .string()
      .trim()
      .toLowerCase()
      .transform((n) => n.replace(/[\s-]+/g, '_'))
      .pipe(
        z
          .string()
          .regex(
            /^[a-z][a-z0-9_]{0,39}$/,
            'use letters, numbers and _ (40 at most), a letter first',
          ),
      ),
    value: z.string().trim().min(1).max(2000),
  })
  .strict();

const SECRET_NAME = /passw(or)?d|secret|token|credential|(api|access|private)_?key/;
const KNOWN_KEYS = /-----BEGIN |\b(sk|rk|pk|whsec|ghp|gho|xox[a-z]|shpat)[-_]\w{6}|\bAKIA\w{8}/;

function refuseSecret(name: string, value: string): void {
  // A long code in a web address is usually fine (a payment or booking link); a webhook
  // address or one with a sign-in in it is as good as a password.
  const words = value.replace(/https?:\/\/[^\s?]+/gi, (url) =>
    /hook|@/i.test(url) ? 'secretaddress000' : ' ',
  );
  if (SECRET_NAME.test(name) || KNOWN_KEYS.test(value) || looksSecret(words)) {
    throw new SamError(
      'VALIDATION',
      'This looks like a key or password. Shared values can be read by the whole team and end up in messages, so connect the account in Settings > Connections instead. (If it is something like an account number, write it with spaces.)',
    );
  }
}

/** The names in {{shared.<name>}} tags anywhere inside a value. */
export function sharedTags(value: unknown): Set<string> {
  const out = new Set<string>();
  for (const m of JSON.stringify(value).matchAll(/\{\{\s*shared\.([a-zA-Z0-9_.-]+)/g)) {
    out.add(m[1] ?? '');
  }
  return out;
}

export function listSharedValues(ctx: Ctx): SharedValue[] {
  return ctx.db
    .prepare('SELECT name, value, updated_at AS updatedAt FROM shared_values ORDER BY name')
    .all() as SharedValue[];
}

/** The shared values as tag values: {"shared.phone": "..."}. */
export function sharedFieldValues(ctx: Ctx): Record<string, string> {
  return Object.fromEntries(listSharedValues(ctx).map((v) => [`shared.${v.name}`, v.value]));
}

/** Tags in a value that name no shared value here. */
export function missingShared(ctx: Ctx, value: unknown): string[] {
  const here = new Set(listSharedValues(ctx).map((v) => v.name));
  return [...sharedTags(value)].filter((name) => !here.has(name));
}

/** Adds a shared value, or changes the one with that name everywhere it is used. */
export function saveSharedValue(ctx: Ctx, value: z.input<typeof input>): SharedValue {
  const v = parseInput(input, value, 'shared value');
  refuseSecret(v.name, v.value);
  const others = listSharedValues(ctx).filter((x) => x.name !== v.name);
  if (others.length >= MAX_VALUES) {
    throw new SamError('CONFLICT', `There can be at most ${String(MAX_VALUES)} shared values`);
  }
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO shared_values (name, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(v.name, v.value, at);
  return { ...v, updatedAt: at };
}

/** Everything that uses a shared value, in plain words. */
export function sharedValueUses(ctx: Ctx, name: string): string[] {
  const texts = (sql: string) => ctx.db.prepare(sql).all() as { name: string; text: string }[];
  const uses = (kind: string, rows: { name: string; text: unknown }[]) =>
    rows.filter((r) => sharedTags(r.text).has(name)).map((r) => `the ${kind} “${r.name}”`);
  return [
    ...new Set([
      ...uses(
        'automation',
        liveDefinitions(ctx).map((w) => ({ name: w.name, text: w.definition })),
      ),
      ...uses('email', texts("SELECT name, subject || ' ' || body AS text FROM email_templates")),
      ...uses('saved email block', texts('SELECT name, body AS text FROM email_saved_blocks')),
      ...uses('snippet', texts('SELECT shortcut AS name, body AS text FROM snippets')),
    ]),
  ];
}

export function deleteSharedValue(ctx: Ctx, name: string): void {
  if (ctx.db.prepare('SELECT 1 FROM shared_values WHERE name = ?').get(name) === undefined) {
    throw notFound('Shared value', name);
  }
  const uses = sharedValueUses(ctx, name);
  if (uses.length > 0) {
    throw new SamError(
      'CONFLICT',
      `“${name}” is still used in ${uses.join(', ')}. Take it out there first.`,
      { details: { uses } },
    );
  }
  ctx.db.prepare('DELETE FROM shared_values WHERE name = ?').run(name);
}
