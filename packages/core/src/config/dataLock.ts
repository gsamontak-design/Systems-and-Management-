import type { Ctx } from '../crm/context.js';
import { fileState, isLocked, openDatabase, setFileKey } from '../db/database.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { provePassword } from '../security/passkeys.js';
import { masterKey, type KeyStore } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';

/**
 * The lock on the data file. Its key comes from the Keychain, so a copied file or backup is
 * unreadable. The recovery code is that same key, for a new Mac or a lost Keychain: it opens
 * the data and the saved connections again.
 */
const SHOWN = 'recovery_code_shown_at';

/** Starts using `key` for `file`; false (and nothing changes) when it doesn't open it. */
function opensWith(file: string, key: string): boolean {
  setFileKey(key);
  if (fileState(file) !== 'locked') return true;
  try {
    openDatabase(file, { log: false }).close();
    return true;
  } catch {
    setFileKey(null);
    return false;
  }
}

/**
 * Before the data is opened: takes the key from the Keychain. Returns it, or null when the
 * Keychain has none that fits. A new key is made only while the data is not locked yet.
 */
export function unlockWithStore(file: string, store: KeyStore): string | null {
  try {
    const key = fileState(file) === 'locked' ? store.read() : masterKey(store);
    return key !== null && opensWith(file, key) ? key : null;
  } catch {
    return null;
  }
}

/** The same with the code a person typed, which is then saved in the Keychain. */
export function unlockWithCode(file: string, store: KeyStore, typed: string): string | null {
  const key = typed.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (key.length !== 64 || !opensWith(file, key)) return null;
  try {
    if (store.read() === null) store.add(key);
  } catch {
    // It works now; SAM asks again the next time it opens.
  }
  return key;
}

export interface DataLockStatus {
  locked: boolean;
  /** Whether somebody has looked up the recovery code. */
  codeShown: boolean;
}

export function dataLockStatus(ctx: Ctx): DataLockStatus {
  const row = ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(SHOWN);
  return { locked: isLocked(ctx.db), codeShown: row !== undefined };
}

/** Tells the owner and admins, once, that there is a recovery code to write down. */
export function tellAboutRecoveryCode(ctx: Ctx): void {
  const { locked, codeShown } = dataLockStatus(ctx);
  if (!locked || codeShown) return;
  if (ctx.db.prepare("SELECT 1 FROM events WHERE type = 'data.locked'").get() !== undefined) return;
  recordEvent(ctx, { type: 'data.locked', anonymousId: 'sam', source: 'system', properties: {} });
}

/** The code, in groups of four, for an owner who types the password once more. */
export function showRecoveryCode(ctx: Ctx, user: User, password: string, key: string): string {
  if (user.role !== 'owner') {
    throw new SamError('FORBIDDEN', 'Only an owner can see the recovery code');
  }
  provePassword(ctx, user, password, 'asking for the recovery code');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(SHOWN, ctx.now().toISOString());
  audit(ctx, { action: 'data.recovery_code_shown', summary: 'Looked up the recovery code' });
  return (key.match(/.{4}/g) ?? []).join(' ');
}
