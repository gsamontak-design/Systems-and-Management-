import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { safeFileName } from '../crm/files.js';
import { randomToken } from '../security/secrets.js';

/**
 * Pictures people add in the email designer (instead of a link to one online). The email
 * says `![alt](sam:<id>)`; when sent, the picture goes along as an inline attachment.
 */
export const MAX_PICTURE_BYTES = 700 * 1024;
const MAX_BASE64 = Math.ceil(MAX_PICTURE_BYTES / 3) * 4;

export interface EmailPicture {
  id: string;
  name: string;
  mime: string;
}

/** The kind of picture, from its first bytes (never from the name it came with). */
function sniff(b: Buffer): string | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

const addSchema = z
  .object({
    name: z.string().max(1000),
    data: z
      .string()
      .min(1, 'the picture is empty')
      .max(MAX_BASE64, 'the picture is larger than 700 KB')
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'is not base64'),
  })
  .strict();

export function addEmailPicture(ctx: Ctx, input: unknown): EmailPicture {
  const v = parseInput(addSchema, input, 'picture');
  const bytes = Buffer.from(v.data, 'base64');
  const mime = sniff(bytes);
  if (mime === null) throw new SamError('VALIDATION', 'Pick a PNG, JPEG, GIF or WebP picture');
  const id = `pic_${randomToken(12)}`;
  const name = safeFileName(v.name);
  ctx.db
    .prepare('INSERT INTO email_pictures (id, name, mime, data, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, mime, bytes, timestamp(ctx));
  return { id, name, mime };
}

export function getEmailPicture(ctx: Ctx, id: string): EmailPicture & { data: Buffer } {
  const row = ctx.db
    .prepare('SELECT id, name, mime, data FROM email_pictures WHERE id = ?')
    .get(id) as (EmailPicture & { data: Buffer }) | undefined;
  if (row === undefined) throw notFound('Picture', id);
  return row;
}

/** Ids of added pictures an email uses (`sam:<id>` in its text). */
export function pictureIds(body: string): string[] {
  return [
    ...new Set([...body.matchAll(/\]\(sam:([A-Za-z0-9_-]{6,64})\)/g)].map((m) => m[1] ?? '')),
  ];
}

/** A picture as a data: address, for previews inside SAM; a missing one shows nothing. */
export function pictureDataUrl(ctx: Ctx, id: string): string {
  const row = ctx.db.prepare('SELECT mime, data FROM email_pictures WHERE id = ?').get(id) as
    { mime: string; data: Buffer } | undefined;
  return row === undefined ? '' : `data:${row.mime};base64,${row.data.toString('base64')}`;
}
