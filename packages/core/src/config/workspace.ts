import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { openDatabase, lockFile, type Db } from '../db/database.js';
import { migrateUp } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { shutAfterRestore } from '../security/shutAfterRestore.js';
import { newId } from '../util/ids.js';
import { applyPendingRestore } from './backups.js';

/**
 * A workspace is one folder that holds everything for one business: its database, backups,
 * logs, AI model files and the files attached to records. Moving or backing up the folder
 * moves or backs up the business.
 */
export const MANIFEST_FILE = 'sam.workspace.json';
export const WORKSPACE_DIRS = ['data', 'backups', 'logs', 'models', 'files'] as const;
export const DATABASE_FILE = join('data', 'sam.sqlite');

const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    name: z.string().trim().min(1).max(200),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type WorkspaceManifest = z.infer<typeof manifestSchema>;

export interface Workspace {
  root: string;
  manifest: WorkspaceManifest;
  path: (...parts: string[]) => string;
}

export interface InitWorkspaceOptions {
  name: string;
  now?: () => Date;
  id?: () => string;
}

function assertAbsolute(root: string): void {
  if (!isAbsolute(root)) {
    throw new SamError('WORKSPACE_INVALID', `Workspace path must be absolute: ${root}`);
  }
}

function toWorkspace(root: string, manifest: WorkspaceManifest): Workspace {
  return { root, manifest, path: (...parts) => join(root, ...parts) };
}

function readManifest(root: string): WorkspaceManifest {
  const file = join(root, MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (cause) {
    throw new SamError('WORKSPACE_INVALID', `Cannot read workspace manifest at ${file}`, { cause });
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SamError('CONFIG_INVALID', `Workspace manifest is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid.toString()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'w' });
  renameSync(tmp, file);
}

function ensureDirs(root: string): void {
  for (const dir of WORKSPACE_DIRS) {
    mkdirSync(join(root, dir), { recursive: true });
  }
}

/** Creates a workspace, or opens it if one already exists at `root`. */
export function initWorkspace(rootPath: string, options: InitWorkspaceOptions): Workspace {
  assertAbsolute(rootPath);
  const root = resolve(rootPath);
  if (existsSync(join(root, MANIFEST_FILE))) {
    return openWorkspace(root);
  }
  if (existsSync(root) && !statSync(root).isDirectory()) {
    throw new SamError('WORKSPACE_INVALID', `Workspace path is not a folder: ${root}`);
  }
  const manifest = manifestSchema.safeParse({
    schemaVersion: 1,
    id: (options.id ?? newId)(),
    name: options.name,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  });
  if (!manifest.success) {
    throw new SamError('CONFIG_INVALID', `Invalid workspace settings: ${manifest.error.message}`);
  }
  mkdirSync(root, { recursive: true });
  ensureDirs(root);
  writeJsonAtomic(join(root, MANIFEST_FILE), manifest.data);
  return toWorkspace(root, manifest.data);
}

/** Opens an existing workspace, restoring any missing standard folders. */
export function openWorkspace(rootPath: string): Workspace {
  assertAbsolute(rootPath);
  const root = resolve(rootPath);
  const manifest = readManifest(root);
  ensureDirs(root);
  return toWorkspace(root, manifest);
}

/**
 * Opens the workspace database and brings its schema up to date. With `restore` (the SAM
 * app only, never a second program sharing the folder), a backup chosen in Settings is put
 * in place first.
 */
export function openWorkspaceDatabase(
  workspace: Workspace,
  options: { restore?: boolean } = {},
): Db {
  const restored = options.restore === true ? applyPendingRestore(workspace) : null;
  // Once, for data from before SAM locked it, or a backup from then. If it can't be done now,
  // everything still works and SAM tries again the next time it opens.
  lockFile(workspace.path(DATABASE_FILE));
  const db = openDatabase(workspace.path(DATABASE_FILE));
  try {
    migrateUp(db, migrations);
    if (restored !== null) shutAfterRestore(db, new Date().toISOString());
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Where the workspace lives: `SAM_HOME` if set, otherwise the platform's usual app-data folder.
 */
export function resolveWorkspaceRoot(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): string {
  const fromEnv = env.SAM_HOME;
  if (fromEnv !== undefined && fromEnv !== '') {
    assertAbsolute(fromEnv);
    return resolve(fromEnv);
  }
  switch (platform) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'SAM');
    case 'win32':
      return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'SAM');
    default:
      return join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'sam');
  }
}
