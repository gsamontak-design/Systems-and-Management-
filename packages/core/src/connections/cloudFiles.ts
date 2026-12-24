import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import {
  attachFile,
  checkRecord,
  FILE_RECORDS,
  MAX_FILE_BYTES,
  RECORD_COLUMN,
  type FileRecord,
  type RecordFile,
} from '../crm/files.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { publicFetch } from '../security/publicFetch.js';
import { audit } from '../team/audit.js';
import { can, type User } from '../team/users.js';
import { isLimited } from '../team/access.js';
import { readBytes } from '../workflows/webRequest.js';
import type { Provider } from './idToken.js';
import { getOwnAccount, listOwnAccounts, ownAccessToken, PROVIDER_NAMES } from './ownAccounts.js';
import {
  askOutside,
  fetchOutside,
  outsideProblem,
  row,
  rowsOf,
  text,
  type OutsideDeps,
  type Row,
} from './outsideCall.js';

/** Finding a file in the business's Google Drive or OneDrive, and putting it on a record. */
export interface CloudFile {
  id: string;
  name: string;
  url: string;
  sizeBytes: number | null;
  changedAt: string | null;
  /** Google's own documents have no file of their own: a copy of one is a PDF. */
  asPdf: boolean;
}
type By = Pick<User, 'role' | 'sees' | 'hiddenFields'> & Partial<Pick<User, 'permissions'>>;

const TEAM_KEY = 'cloud_files_team';
/** Whether everybody who may change records may search, or only owners and admins. */
export const cloudFilesForTeam = (ctx: Ctx) =>
  ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(TEAM_KEY) !== undefined;

export function setCloudFilesForTeam(ctx: Ctx, on: boolean): boolean {
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(TEAM_KEY);
  if (on) ctx.db.prepare("INSERT INTO workspace_meta (key, value) VALUES (?, '1')").run(TEAM_KEY);
  audit(ctx, {
    action: 'cloud_files.team',
    objectType: 'own_account',
    objectId: 'files',
    summary: on
      ? 'Let the whole team search the connected Google Drive and OneDrive'
      : 'Only owners and admins search the connected Google Drive and OneDrive',
  });
  return on;
}

/** The drives a person may search here. */
export const cloudDrives = (ctx: Ctx, by: By) =>
  isLimited(by) || !(can(by, 'configure') || cloudFilesForTeam(ctx))
    ? []
    : listOwnAccounts(ctx, 'files').map(({ id, provider, email }) => ({ id, provider, email }));

function drive(ctx: Ctx, by: By, accountId: string): Provider {
  if (!cloudDrives(ctx, by).some((d) => d.id === accountId)) {
    throw new SamError('FORBIDDEN', 'You may not search that drive. Ask an owner or admin.');
  }
  return getOwnAccount(ctx, accountId).provider;
}

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const ONEDRIVE = 'https://graph.microsoft.com/v1.0/me/drive';
const FIELDS = 'id,name,mimeType,size,webViewLink,modifiedTime';
const GOOGLE_OWN = 'application/vnd.google-apps.';
const GOOGLE_PDF = ['document', 'spreadsheet', 'presentation', 'drawing'].map(
  (k) => GOOGLE_OWN + k,
);

function fileFrom(provider: Provider, f: Row): CloudFile | null {
  const google = provider === 'google';
  const id = text(f.id);
  const url = text(google ? f.webViewLink : f.webUrl);
  if (id === null || url === null || url.length > 2000 || !url.startsWith('https://')) return null;
  const kind = text(f.mimeType) ?? '';
  if (google ? kind.startsWith(GOOGLE_OWN) && !GOOGLE_PDF.includes(kind) : f.file === undefined) {
    return null;
  }
  const size = Number(f.size);
  return {
    id,
    name: (text(f.name) ?? 'File').slice(0, 300),
    url,
    sizeBytes: f.size === undefined || !Number.isFinite(size) ? null : size,
    changedAt: text(google ? f.modifiedTime : f.lastModifiedDateTime),
    asPdf: kind.startsWith(GOOGLE_OWN),
  };
}

/** Files whose name or text has these words, at most 25. */
export async function searchCloudFiles(
  ctx: Ctx,
  by: By,
  input: { accountId: string; words: string },
  deps: OutsideDeps = {},
): Promise<CloudFile[]> {
  const provider = drive(ctx, by, input.accountId);
  const words = parseInput(
    z.string().trim().min(2, 'type at least two letters').max(200),
    input.words,
    'search',
  );
  const address =
    provider === 'google'
      ? `${DRIVE}?${new URLSearchParams({
          q: `fullText contains '${words.replace(/[\\']/g, '\\$&')}' and trashed = false`,
          fields: `files(${FIELDS})`,
          pageSize: '25',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
        }).toString()}`
      : `${ONEDRIVE}/root/search(q='${encodeURIComponent(words.replaceAll("'", "''"))}')?$top=25`;
  const a = await askOutside(
    PROVIDER_NAMES[provider],
    address,
    { token: await ownAccessToken(ctx, input.accountId, 'files', deps) },
    deps,
  );
  if (a.status !== 200) throw outsideProblem(PROVIDER_NAMES[provider], a);
  return rowsOf(provider === 'google' ? a.body.files : a.body.value).flatMap((f) => {
    const file = fileFrom(provider, f);
    return file === null ? [] : [file];
  });
}

const pickSchema = z
  .object({
    accountId: z.string().min(1),
    fileId: z.string().min(1).max(500),
    recordType: z.enum(FILE_RECORDS),
    recordId: z.string().min(1).max(100),
  })
  .strict();
export type CloudPick = z.input<typeof pickSchema>;

/** Asks the drive itself about the file, so the screen can't slip in another address. */
async function look(ctx: Ctx, by: By, input: CloudPick, deps: OutsideDeps) {
  const v = parseInput(pickSchema, input, 'file');
  const provider = drive(ctx, by, v.accountId);
  checkRecord(ctx, v.recordType, v.recordId);
  const id = encodeURIComponent(v.fileId);
  const at = provider === 'google' ? `${DRIVE}/${id}` : `${ONEDRIVE}/items/${id}`;
  const token = await ownAccessToken(ctx, v.accountId, 'files', deps);
  const a = await askOutside(
    PROVIDER_NAMES[provider],
    provider === 'google' ? `${at}?fields=${FIELDS}&supportsAllDrives=true` : at,
    { token },
    deps,
  );
  if (a.status !== 200) throw outsideProblem(PROVIDER_NAMES[provider], a);
  const file = fileFrom(provider, row(a.body));
  if (file === null) throw new SamError('VALIDATION', 'Only a file can be chosen, not a folder');
  return { ...v, provider, at, token, file };
}

export interface CloudLink {
  id: string;
  provider: Provider;
  name: string;
  url: string;
  addedBy: string | null;
  createdAt: string;
}
const SELECT = `SELECT id, provider, name, url, added_by AS addedBy, created_at AS createdAt
  FROM cloud_links`;

/** Puts a link on a record; the file itself stays where it is. */
export async function linkCloudFile(
  ctx: Ctx,
  by: By,
  input: CloudPick,
  deps: OutsideDeps = {},
): Promise<CloudLink> {
  const v = await look(ctx, by, input, deps);
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO cloud_links (id, provider, name, url, ${RECORD_COLUMN[v.recordType]}, added_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.provider,
      v.file.name,
      v.file.url,
      v.recordId,
      ctx.actor?.kind === 'user' ? ctx.actor.id : null,
      timestamp(ctx),
    );
  return ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id) as CloudLink;
}

/** Saves a copy of the file in SAM, like any other file on a record (10 MB at most). */
export async function copyCloudFile(
  ctx: Ctx,
  workspace: Workspace,
  by: By,
  input: CloudPick,
  deps: OutsideDeps = {},
): Promise<RecordFile> {
  const v = await look(ctx, by, input, deps);
  const name = PROVIDER_NAMES[v.provider];
  const big = () =>
    new SamError('VALIDATION', 'The file is larger than 10 MB. Add a link to it instead.');
  if ((v.file.sizeBytes ?? 0) > MAX_FILE_BYTES) throw big();
  const got = await fetchOutside(
    name,
    v.provider === 'microsoft'
      ? `${v.at}/content`
      : v.file.asPdf
        ? `${v.at}/export?mimeType=application%2Fpdf`
        : `${v.at}?alt=media&supportsAllDrives=true`,
    MAX_FILE_BYTES,
    { token: v.token },
    deps,
  );
  let { status, bytes } = got;
  if (got.next !== null && status >= 300 && status < 400) {
    // Microsoft keeps the bytes on another server; that address works by itself, so the key
    // stays here.
    const url = new URL(got.next);
    if (url.protocol !== 'https:') throw new SamError('CONFLICT', `${name} sent a bad address`);
    try {
      const res = await publicFetch(
        url,
        { signal: AbortSignal.timeout(60_000) },
        deps.fetch === undefined
          ? {}
          : { fetch: deps.fetch, lookup: () => Promise.resolve(['17.0.0.1']) },
      );
      status = res.status;
      bytes = await readBytes(res, MAX_FILE_BYTES + 1);
    } catch (cause) {
      throw new SamError('CONFLICT', `The file could not be fetched from ${name}`, { cause });
    }
  }
  if (bytes.length > MAX_FILE_BYTES) throw big();
  if (status !== 200) {
    throw new SamError(
      'CONFLICT',
      `${name} did not give the file (${String(status)}). Add a link to it instead.`,
    );
  }
  return attachFile(ctx, workspace, {
    recordType: v.recordType,
    recordId: v.recordId,
    name: v.file.asPdf ? `${v.file.name}.pdf` : v.file.name,
    data: bytes.toString('base64'),
  });
}

export function listCloudLinks(ctx: Ctx, type: FileRecord, recordId: string): CloudLink[] {
  const t = parseInput(z.enum(FILE_RECORDS), type, 'record type');
  checkRecord(ctx, t, recordId);
  return ctx.db
    .prepare(`${SELECT} WHERE ${RECORD_COLUMN[t]} = ? ORDER BY created_at DESC, id DESC`)
    .all(recordId) as CloudLink[];
}

export const canRemoveCloudLink = (l: CloudLink, by: Pick<User, 'id' | 'role'>) =>
  can(by, 'delete') || l.addedBy === by.id;

/** Takes the link off; the file in the drive stays. */
export function removeCloudLink(ctx: Ctx, id: string, by: Pick<User, 'id' | 'role'>): void {
  const l = ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id) as CloudLink | undefined;
  if (l === undefined) throw notFound('Link', id);
  if (!canRemoveCloudLink(l, by)) {
    throw new SamError('FORBIDDEN', 'Only the person who added a link, or an admin, can remove it');
  }
  ctx.db.prepare('DELETE FROM cloud_links WHERE id = ?').run(id);
}
