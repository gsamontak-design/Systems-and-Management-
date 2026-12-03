import {
  createCtx,
  findUserByEmail,
  openWorkspace,
  openWorkspaceDatabase,
  resolveWorkspaceRoot,
  SamError,
  type Ctx,
  type User,
} from '@sam/core';
import type { WriteMode } from './server.js';

/**
 * What `sam-mcp` needs from its command line:
 *   sam-mcp --user sam@bloom.example [--workspace /path/to/SAM] [--writes approve|off] [--client "Claude Desktop"]
 */
export interface CliOptions {
  workspace: string;
  userEmail: string;
  writes: WriteMode;
  clientName: string;
}

const USAGE =
  'Usage: sam-mcp --user <your SAM login email> [--workspace <folder>] [--writes approve|off] [--client <name>]';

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
  const userEmail = values.get('--user') ?? env.SAM_USER ?? '';
  if (userEmail === '') throw new SamError('VALIDATION', `Say which SAM user to act as. ${USAGE}`);
  const writes = values.get('--writes') ?? 'approve';
  if (writes !== 'approve' && writes !== 'off') {
    throw new SamError('VALIDATION', `--writes must be approve or off. ${USAGE}`);
  }
  return {
    workspace: values.get('--workspace') ?? resolveWorkspaceRoot(env, home, platform),
    userEmail,
    writes,
    clientName: (values.get('--client') ?? 'Claude or Codex').slice(0, 60),
  };
}

/** Opens the workspace and finds the user the outside AI will act for. */
export function openForMcp(options: CliOptions): { ctx: Ctx; user: User; close: () => void } {
  const db = openWorkspaceDatabase(openWorkspace(options.workspace));
  const ctx = createCtx(db);
  const user = findUserByEmail(ctx, options.userEmail);
  if (user?.disabledAt !== null) {
    db.close();
    throw new SamError('UNAUTHORIZED', `${options.userEmail} is not an active SAM user`);
  }
  return { ctx, user, close: () => db.close() };
}
