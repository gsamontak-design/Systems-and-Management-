import { notFound } from '../crm/validation.js';
import { randomBytes } from 'node:crypto';
import { timestamp, type Ctx } from '../crm/context.js';
import { getSettings } from '../settings/settings.js';
import { relayCan } from '../relay/relayCan.js';

/**
 * The random code on each invoice and quote. Whoever got the paper can ask online whether SAM
 * really made it (see documentPages.ts). An invoice also has a page to pay on, with a secret of
 * its own, because the code is printed and read out.
 */
export interface DocumentCode {
  code: string;
  payToken: string | null;
}

/** No I, L, O or U, so it can be read out and typed over. 20 of these hold 100 random bits. */
const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newCode = () => Array.from(randomBytes(20), (b) => LETTERS[b % 32]).join('');

/** "7K2MQ-9WZ4T-0B3XN-5RHC8", as it is printed. */
export const codeInFives = (code: string): string => code.replace(/(.{5})(?=.)/g, '$1-');

export function documentCode(ctx: Ctx, kind: 'invoice' | 'quote', id: string): DocumentCode | null {
  const row = ctx.db
    .prepare(`SELECT code, pay_token AS payToken FROM document_codes WHERE ${kind}_id = ?`)
    .get(id) as DocumentCode | undefined;
  return row ?? null;
}

/** Gives a document its code, once. */
export function giveCode(ctx: Ctx, kind: 'invoice' | 'quote', id: string): DocumentCode {
  ctx.db
    .prepare(
      `INSERT INTO document_codes (code, ${kind}_id, pay_token, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(${kind}_id) DO NOTHING`,
    )
    .run(
      newCode(),
      id,
      kind === 'invoice' ? randomBytes(32).toString('base64url') : null,
      timestamp(ctx),
    );
  const given = documentCode(ctx, kind, id);
  if (given === null) throw notFound('Document', id);
  return given;
}

const ON = 'document_pages_on';

/** Whether the owner lets customers check documents, and see how to pay, online. Off at first. */
export const documentPagesOn = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(ON) !== undefined;

export function setDocumentPages(ctx: Ctx, on: boolean): void {
  ctx.db
    .prepare(
      on
        ? "INSERT INTO workspace_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING"
        : 'DELETE FROM workspace_meta WHERE key = ?',
    )
    .run(ON);
}

/** The start of the business's online pages; null when they are off or can't show these yet. */
const pagesAt = (ctx: Ctx): string | null =>
  documentPagesOn(ctx) && relayCan(ctx, 'checks')
    ? (getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '') ?? null)
    : null;

/** Where an invoice can be paid; null when there is no such page. */
export function payPageUrl(ctx: Ctx, invoiceId: string): string | null {
  const [at, code] = [pagesAt(ctx), documentCode(ctx, 'invoice', invoiceId)];
  return at === null || code?.payToken == null ? null : `${at}/pay/${code.payToken}`;
}

/** Where anyone holding the document can check it; null when there is no such page. */
export function checkOf(
  ctx: Ctx,
  kind: 'invoice' | 'quote',
  id: string,
): { code: string; url: string; page: string } | null {
  const [at, code] = [pagesAt(ctx), documentCode(ctx, kind, id)];
  return at === null || code === null
    ? null
    : { code: codeInFives(code.code), url: `${at}/check/${code.code}`, page: `${at}/check` };
}

/** The line about checking the document, for the email it goes out with. */
export function checkParagraphs(ctx: Ctx, kind: 'invoice' | 'quote', id: string) {
  const check = checkOf(ctx, kind, id);
  return check === null
    ? []
    : [
        `Is this ${kind} really from us? You can check it with the code ${check.code}.`,
        { label: `Check this ${kind}`, url: check.url },
      ];
}
