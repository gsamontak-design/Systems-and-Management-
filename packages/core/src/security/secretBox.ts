import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import type { Db } from '../db/database.js';
import { sha256 } from './secrets.js';

/**
 * The keys to the business's own accounts (mailbox, Stripe, Twilio, relay, apps, private
 * calendar links) are kept in the database encrypted, with a key that lives in the macOS
 * Keychain and never in the workspace folder. So a copied database or backup does not give
 * them away. It does not stop a program already running as the same Mac user.
 *
 * Without a Keychain (another system, or it said no) SAM keeps working as before and says so.
 */
export interface KeyStore {
  /** The saved key, or null when there is none yet. Throws when it can't be asked. */
  read: () => string | null;
  /** Saves a new key. Never replaces one that is there. */
  add: (key: string) => void;
}

/** Everything encrypted, with what people call it. "app:" covers every app connection,
 * "mailbox_account:" every mailbox after the first, "phone:" every paired phone, and "own_app:"
 * and "own_account:" the business's own Google and Microsoft apps and accounts. */
const SECRETS: Record<string, string> = {
  mailbox_account: 'Your mailbox',
  sms_account: 'Twilio (texts)',
  stripe_account: 'Stripe',
  relay_connection: 'The website relay',
  relay_private_key: 'The website relay',
  calendar_feeds: 'Private calendar links',
  away_backup_key: 'The passphrase for copies in another place',
  signing_key: 'The key that seals signed documents',
  ai_receipts_key: 'The key that signs the AI’s log',
  network_certificate: 'The certificate for other computers',
  calendar_account: 'The calendar SAM writes to',
  zoom_account: 'Zoom',
};
const nameOf = (key: string) =>
  key.startsWith('app:')
    ? `${key.slice(4, 5).toUpperCase()}${key.slice(5).replace(/:.*$/, '').replaceAll('-', ' ')}`
    : key.startsWith('phone:')
      ? 'A paired phone'
      : key.startsWith('own_')
        ? 'Google and Microsoft'
        : (SECRETS[key] ?? 'Another mailbox');

const PREFIX = 'enc:v1:';

interface Box {
  /** Null when new secrets can't be encrypted now. */
  key: Buffer | null;
  /** Why the Keychain could not be used, or null. */
  problem: string | null;
}
const boxes = new WeakMap<Db, Box>();

const keyId = (key: Buffer) => sha256(key.toString('hex')).slice(0, 12);

function seal(key: Buffer, name: string, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  // Bound to its name, so one saved secret can't be swapped for another.
  cipher.setAAD(Buffer.from(name));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${PREFIX}${keyId(key)}:${iv.toString('base64url')}:${data.toString('base64url')}`;
}

/** The text inside, or null when it was sealed with another key or was changed. */
function unseal(key: Buffer, name: string, sealed: string): string | null {
  const [id, iv, data] = sealed.slice(PREFIX.length).split(':');
  if (id !== keyId(key)) return null;
  try {
    const bytes = Buffer.from(data ?? '', 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv ?? '', 'base64url'));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
}

/** The same sealing for a text that goes out, with a key of its own (revenue/partners.ts). */
export { seal as sealText, unseal as openText };

function rows(db: Db): { key: string; value: string }[] {
  const names = Object.keys(SECRETS);
  return db
    .prepare(
      `SELECT key, value FROM workspace_meta
       WHERE key LIKE 'app:%' OR key LIKE 'mailbox_account:%' OR key LIKE 'phone:%'
         OR key LIKE 'own_app:%' OR key LIKE 'own_account:%' OR key LIKE 'partner:%'
         OR key IN (${names.map(() => '?').join(', ')}) ORDER BY key`,
    )
    .all(...names) as { key: string; value: string }[];
}

/** A saved secret, or null when there is none or it can't be opened on this Mac. */
export function readSecret(ctx: Ctx, name: string): string | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(name) as
    { value: string } | undefined;
  if (row === undefined) return null;
  if (!row.value.startsWith(PREFIX)) return row.value;
  const key = boxes.get(ctx.db)?.key ?? null;
  return key === null ? null : unseal(key, name, row.value);
}

export function saveSecret(ctx: Ctx, name: string, text: string): void {
  const key = boxes.get(ctx.db)?.key ?? null;
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(name, key === null ? text : seal(key, name, text));
}

/**
 * True when a saved secret is there but can't be opened now, and may open again later (the
 * Keychain said no), so it must not be replaced by a new one.
 */
export function secretMayReturn(ctx: Ctx, name: string): boolean {
  return (
    boxes.get(ctx.db)?.key == null &&
    ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(name) !== undefined
  );
}

export interface SecretStatus {
  /** Whether new secrets are encrypted. */
  encrypted: boolean;
  problem: string | null;
  /** Connections to enter again: their keys belong to another Mac's Keychain. */
  enterAgain: string[];
}

export function secretStatus(ctx: Ctx): SecretStatus {
  const box = boxes.get(ctx.db);
  return {
    encrypted: box?.key != null,
    problem: box?.problem ?? null,
    enterAgain: [
      ...new Set(
        rows(ctx.db)
          .filter((r) => r.value.startsWith(PREFIX) && readSecret(ctx, r.key) === null)
          .map((r) => nameOf(r.key)),
      ),
    ],
  };
}

const REFUSED =
  "SAM couldn't use your Mac's Keychain, so the keys to your connections are not encrypted. Everything still works. Unlock the Keychain (or restart your Mac) and open SAM again.";

/** The key from the store, made and saved first if there is none. Read back before it's trusted. */
export function masterKey(store: KeyStore): string {
  let hex = store.read();
  if (hex === null) {
    const made = randomBytes(32).toString('hex');
    store.add(made);
    hex = store.read();
    if (hex !== made) throw new Error('The Keychain did not give back the key it was given');
  }
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('The key in the Keychain is not valid');
  return hex;
}

/**
 * Turns on encrypted secrets for an open database and moves the plain ones over: each is
 * encrypted, written, read back and compared, all in one step that is undone if anything
 * does not match. Then the plain text is wiped from the file.
 */
export function protectSecrets(db: Db, store: KeyStore): void {
  let key: Buffer;
  try {
    key = Buffer.from(masterKey(store), 'hex');
  } catch {
    boxes.set(db, { key: null, problem: REFUSED });
    return;
  }
  boxes.set(db, { key, problem: null });
  const plain = rows(db).filter((r) => !r.value.startsWith(PREFIX));
  if (plain.length === 0) return;
  try {
    db.pragma('secure_delete = ON');
    db.transaction(() => {
      const write = db.prepare('UPDATE workspace_meta SET value = ? WHERE key = ?');
      const read = db.prepare('SELECT value FROM workspace_meta WHERE key = ?');
      for (const r of plain) {
        write.run(seal(key, r.key, r.value), r.key);
        const back = read.get(r.key) as { value: string };
        if (unseal(key, r.key, back.value) !== r.value) {
          throw new SamError('CONFLICT', `Could not check the encrypted copy of ${nameOf(r.key)}`);
        }
      }
    })();
  } catch {
    // Undone: the plain ones are still there and still work.
    boxes.set(db, {
      key: null,
      problem:
        'SAM could not finish encrypting the keys to your connections, so they stay as they were. Everything still works. SAM tries again the next time it opens.',
    });
    return;
  }
  try {
    // Older versions of the plain text can sit in unused parts of the file and its log.
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Another program has the file open: only leftovers stay, and the next backup drops them.
  }
}

/** Runs the Mac's `security` command. Tests give their own and never touch the real Keychain. */
export type RunSecurity = (
  args: string[],
  input?: string,
) => { status: number | null; stdout: string };

const runSecurity: RunSecurity = (args, input) => {
  const r = spawnSync('/usr/bin/security', args, {
    encoding: 'utf8',
    timeout: 60_000,
    ...(input === undefined ? {} : { input }),
  });
  return { status: r.status, stdout: r.stdout };
};

const NOT_FOUND = 44;

/** The macOS Keychain, one item per workspace. */
export function keychainStore(workspaceId: string, run: RunSecurity = runSecurity): KeyStore {
  if (!/^[A-Za-z0-9_-]+$/.test(workspaceId)) {
    throw new SamError('CONFIG_INVALID', 'The workspace id has characters it should not have');
  }
  const item = `-a ${workspaceId} -s sam-connection-keys`;
  return {
    read: () => {
      const r = run(['find-generic-password', ...item.split(' '), '-w']);
      if (r.status === 0) return r.stdout.trim();
      if (r.status === NOT_FOUND) return null;
      throw new Error(`The Keychain answered ${String(r.status)}`);
    },
    // Given on standard input, so the key never shows in the list of running programs.
    add: (key) => {
      run(['-i'], `add-generic-password ${item} -w ${key}\n`);
    },
  };
}

/**
 * The key in a file of its own, for a server without a keychain. Only as safe as that file:
 * it must stay out of the workspace folder and its backups, and be readable by SAM alone.
 */
export function fileKeyStore(path: string): KeyStore {
  return {
    read: () => {
      let mode: number;
      try {
        ({ mode } = statSync(path));
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return null;
        throw error;
      }
      if ((mode & 0o077) !== 0) {
        throw new Error(`Other people on this computer can read ${path}. Run: chmod 600 ${path}`);
      }
      return readFileSync(path, 'utf8').trim();
    },
    add: (key) => {
      writeFileSync(path, `${key}\n`, { mode: 0o600, flag: 'wx' });
    },
  };
}

/** Where this computer keeps the key; nowhere (nothing is encrypted) without either of these. */
export function keyStoreHere(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ((workspaceId: string) => KeyStore) | undefined {
  if (platform === 'darwin') return (id) => keychainStore(id);
  // On a server without a keychain, the owner may keep the key in a file of its own.
  const file = env.SAM_KEY_FILE;
  return file === undefined ? undefined : () => fileKeyStore(file);
}
