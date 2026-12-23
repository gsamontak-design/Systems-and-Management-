import {
  createCtx,
  DATABASE_FILE,
  fileState,
  unlockWithStore,
  type KeyStore,
  openWorkspace,
  openWorkspaceDatabase,
  resolveWorkspaceRoot,
  SamError,
  userForAiKey,
  type Ctx,
  type User,
} from '@sam/core';
import type { WriteMode } from './server.js';

/**
 * What `sam-mcp` needs from its command line:
 *   SAM_KEY=<key> sam-mcp [--workspace /path/to/SAM] [--writes approve|off] [--client "Claude Desktop"]
 * The key comes from SAM and says whose connection it is. It is read from the environment, not
 * the command line, where every program on the computer could see it.
 */
export interface CliOptions {
  workspace: string;
  key: string;
  writes: WriteMode;
  clientName: string;
}

const USAGE =
  'Usage: SAM_KEY=<key from SAM> sam-mcp [--workspace <folder>] [--writes approve|off] [--client <name>]';

export function parseArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): CliOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] ?? '';
    const value = argv[i + 1];
    if (!['--user', '--workspace', '--writes', '--client'].includes(flag) || value === undefined) {
      throw new SamError(
        'VALIDATION',
        `${flag === '' ? 'Missing option' : `Unknown or empty option ${flag}`}. ${USAGE}`,
      );
    }
    values.set(flag, value);
    i++;
  }
  const key = (env.SAM_KEY ?? '').trim();
  if (key === '') {
    throw new SamError(
      'UNAUTHORIZED',
      `${values.has('--user') || env.SAM_USER !== undefined ? 'An email address is no longer enough to connect to SAM: each AI app now has its own key. ' : 'This AI app has no key for SAM yet. '}In SAM, open Your sign-in, press “Connect an AI app” and put the new setup in place of the old one. ${USAGE}`,
    );
  }
  const writes = values.get('--writes') ?? 'approve';
  if (writes !== 'approve' && writes !== 'off') {
    throw new SamError('VALIDATION', `--writes must be approve or off. ${USAGE}`);
  }
  return {
    workspace: values.get('--workspace') ?? resolveWorkspaceRoot(env, home, platform),
    key,
    writes,
    clientName: (values.get('--client') ?? 'Claude or Codex').slice(0, 60),
  };
}

/**
 * Opens the workspace and finds the user the key belongs to. `check` finds them again, so a
 * key that is stopped, or a person whose role changes, counts at once.
 */
export function openForMcp(
  options: CliOptions,
  keyStore?: (workspaceId: string) => KeyStore,
): {
  ctx: Ctx;
  user: User;
  check: () => User;
  close: () => void;
} {
  const workspace = openWorkspace(options.workspace);
  const file = workspace.path(DATABASE_FILE);
  // Only SAM itself locks the data; here a key is needed when it is locked already.
  if (fileState(file) === 'locked') {
    const store = keyStore?.(workspace.manifest.id);
    if (store === undefined || unlockWithStore(file, store) === null) {
      throw new SamError('DB_OPEN_FAILED', 'SAM’s data is locked. Open SAM first, then try again.');
    }
  }
  const db = openWorkspaceDatabase(workspace);
  const ctx = createCtx(db);
  const check = () => userForAiKey(ctx, options.key);
  try {
    return { ctx, user: check(), check, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
