import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { APP_NAMES, APPS, type AppName } from './apps.js';
import { accountKey } from './loginRule.js';
import { liveDefinitions } from './uses.js';

/** Further accounts of an app automations send to, besides its first connection. */
export interface AppAccount {
  id: string;
  app: AppName;
  /** What the person calls it, e.g. "Leeds office". */
  name: string;
  /** False when its key can't be read now, e.g. in a practice copy. */
  connected: boolean;
}

const nameSchema = z.string().trim().min(1).max(60);

export function listAppAccounts(ctx: Ctx): AppAccount[] {
  const rows = ctx.db.prepare('SELECT id, app, name FROM app_accounts ORDER BY app, name').all();
  return (rows as Omit<AppAccount, 'connected'>[]).map((r) => ({
    ...r,
    connected: readSecret(ctx, accountKey(r.app, r.id)) !== null,
  }));
}

/** Connects one more account. Its key is kept with the other secrets and never shown again. */
export function addAppAccount(
  ctx: Ctx,
  input: { app: string; name: string; settings: unknown },
): AppAccount {
  const app = parseInput(z.enum(APP_NAMES), input.app, 'app');
  const name = parseInput(nameSchema, input.name, 'name');
  const settings = parseInput(APPS[app].schema, input.settings, `${APPS[app].label} settings`);
  if (ctx.db.prepare('SELECT 1 FROM app_accounts WHERE app = ? AND name = ?').get(app, name)) {
    throw new SamError(
      'CONFLICT',
      `There is already a ${APPS[app].label} account called “${name}”`,
    );
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare('INSERT INTO app_accounts (id, app, name, created_at) VALUES (?, ?, ?, ?)')
      .run(id, app, name, timestamp(ctx));
    saveSecret(ctx, accountKey(app, id), JSON.stringify(settings));
  })();
  return { id, app, name, connected: true };
}

/** Forgets an account and its key. Refused while an automation still chooses it. */
export function removeAppAccount(ctx: Ctx, id: string): void {
  const found = listAppAccounts(ctx).find((a) => a.id === id);
  if (found === undefined) throw notFound('Account', id);
  const user = liveDefinitions(ctx).find((w) => JSON.stringify(w.definition).includes(id));
  if (user !== undefined) {
    throw new SamError('CONFLICT', `“${user.name}” uses this account. Change that first`);
  }
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(accountKey(found.app, id));
    ctx.db.prepare('DELETE FROM app_accounts WHERE id = ?').run(id);
  })();
}
