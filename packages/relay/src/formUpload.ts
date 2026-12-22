import { fileKind, MAX_CHAT_FILE_BYTES } from './chatFiles.js';

/** Files one entry may bring. Must match MAX_FORM_FILES in core/forms/forms.ts. */
export const MAX_FORM_FILES = 3;
/** The files, the answers and the wrapping around them. */
export const MAX_UPLOAD_FORM_BYTES = MAX_FORM_FILES * MAX_CHAT_FILE_BYTES + 128 * 1024;

export interface UploadedFile {
  key: string;
  name: string;
  bytes: Uint8Array;
}

/**
 * Reads a website form that came with files. Only questions the app published as a file question
 * may carry one, and each file is checked by its contents. Anything wrong is said in words the
 * visitor understands.
 */
export async function readUploadForm(
  request: Request,
  fileKeys: readonly string[],
): Promise<
  | { entries: [string, string][]; files: UploadedFile[] }
  | { status: number; title: string; message: string }
> {
  const wrong = (status: number, title: string, message: string) => ({ status, title, message });
  const unread = wrong(400, 'Please try again', 'The form could not be read');
  const big = wrong(413, 'That is too big', 'Each file can be 5 MB at most. Send a smaller one.');
  if (Number(request.headers.get('content-length') ?? '0') > MAX_UPLOAD_FORM_BYTES) return big;
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the way to read an upload on Cloudflare
  const form = await request.formData().catch(() => null);
  if (form === null) return unread;
  const entries: [string, string][] = [];
  const files: UploadedFile[] = [];
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      entries.push([key, value]);
      continue;
    }
    // A question left empty arrives as a file without a name or contents.
    if (value.size === 0) continue;
    if (!fileKeys.includes(key) || files.some((f) => f.key === key)) return unread;
    if (value.size > MAX_CHAT_FILE_BYTES) return big;
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (fileKind(bytes) === null) {
      return wrong(
        415,
        'That file can’t be sent',
        'Only pictures (JPG, PNG, GIF, WebP) and PDF files can be sent.',
      );
    }
    files.push({ key, name: value.name.trim().slice(0, 200) || 'file', bytes });
  }
  return { entries, files };
}
