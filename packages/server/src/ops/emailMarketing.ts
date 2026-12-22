import { z } from 'zod';
import {
  addPersonalDetail,
  composeEmail,
  createFolder,
  createSavedBlock,
  deleteFolder,
  deleteSavedBlock,
  emailCheck,
  emailContent,
  emailRecords,
  FOLDER_KINDS,
  getContact,
  getSettings,
  getTemplate,
  isLimited,
  listFolders,
  listSavedBlocks,
  moveToFolder,
  personalDetails,
  pictureDataUrl,
  preferenceLink,
  recordTags,
  renameFolder,
  SamError,
  seenBy,
  suggestedProducts,
  updateSavedBlock,
  type Ctx,
  type RecordChoice,
  type User,
} from '@sam/core';
import { as, checked, obj, optStr, str, type Args, type Operation } from '../opkit.js';

const kindSchema = z.enum(FOLDER_KINDS);

/** The deal and ticket chosen on the screen. */
export const aboutArg = (a: Args): RecordChoice => ({
  dealId: optStr(a, 'dealId'),
  ticketId: optStr(a, 'ticketId'),
});

/**
 * The deal and ticket an email may use. Sending runs with everything in reach, so for someone
 * who sees only part it is worked out from what they see, and refused when the email would
 * tell more than that.
 */
export async function aboutFor(
  c: Ctx,
  user: User,
  templateId: string,
  contactId: string,
  about: RecordChoice,
): Promise<RecordChoice> {
  if (!isLimited(user)) return about;
  const t = getTemplate(c, templateId);
  const fill = (x: Ctx, choice: RecordChoice) =>
    emailContent(x, t, getContact(x, contactId), getSettings(x)?.businessName ?? '', choice);
  const seen = await seenBy(c, user, (x) => fill(x, about));
  const choice = { dealId: seen.deal?.id ?? '', ticketId: seen.ticket?.id ?? '' };
  const whole = fill(c, choice);
  const tells = recordTags(`${t.subject}\n${whole.used}`).some(
    (tag) => (whole.values[tag] ?? '') !== (seen.values[tag] ?? ''),
  );
  if (tells) {
    throw new SamError(
      'FORBIDDEN',
      'This email uses details of a deal or ticket that are hidden from you',
    );
  }
  return choice;
}

export const emailMarketingOps: Record<string, Operation> = {
  savedBlocks: { permission: 'read', reads: true, run: (c) => listSavedBlocks(c) },
  createSavedBlock: {
    permission: 'write',
    run: (c, a) => createSavedBlock(c, as(obj(a, 'block'))),
  },
  updateSavedBlock: {
    permission: 'write',
    run: (c, a) => updateSavedBlock(c, str(a, 'id'), as(obj(a, 'block'))),
  },
  deleteSavedBlock: {
    permission: 'write',
    run: (c, a) => {
      deleteSavedBlock(c, str(a, 'id'));
      return { ok: true };
    },
  },
  folders: {
    permission: 'read',
    reads: true,
    run: (c, a) => listFolders(c, checked(kindSchema, a.kind, 'kind')),
  },
  createFolder: { permission: 'write', run: (c, a) => createFolder(c, a.name) },
  renameFolder: { permission: 'write', run: (c, a) => renameFolder(c, str(a, 'id'), a.name) },
  deleteFolder: {
    permission: 'write',
    run: (c, a) => {
      deleteFolder(c, str(a, 'id'));
      return { ok: true };
    },
  },
  moveToFolder: {
    permission: 'write',
    run: (c, a) => {
      const kind = checked(kindSchema, a.kind, 'kind');
      moveToFolder(c, kind, str(a, 'id'), optStr(a, 'folderId') ?? null);
      return { ok: true };
    },
  },
  emailRecords: {
    permission: 'read',
    reads: true,
    run: (c, a) => emailRecords(c, str(a, 'contactId')),
  },
  suggestedProducts: {
    permission: 'read',
    reads: true,
    run: (c, a) => suggestedProducts(c, str(a, 'contactId')),
  },
  emailCheck: {
    permission: 'read',
    reads: true,
    run: (c, a) => emailCheck(c, str(a, 'templateId')),
  },
  /** An email as one person would get it, for the inbox preview. Nothing in it is tracked. */
  inboxPreview: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => {
      const e = composeEmail(c, str(a, 'templateId'), str(a, 'contactId'), 'preview', undefined, {
        signatureOf: user.id,
        about: aboutArg(a),
        preview: true,
      });
      return {
        from: e.from,
        subject: e.subject,
        // The first words, shown after the subject in the list of emails.
        snippet: e.text.replace(/\s+/g, ' ').trim().slice(0, 140),
        html: e.html.replace(/src="cid:([^"@]+)[^"]*"/g, (whole, id: string) => {
          try {
            return `src="${pictureDataUrl(c, id)}"`;
          } catch {
            return whole;
          }
        }),
      };
    },
  },
  // Whoever has the link can change what the person gets, so not for people who only look.
  preferenceLink: {
    permission: 'write',
    reads: true,
    run: (c, a) => preferenceLink(c, str(a, 'contactId')),
  },
  personalDetails: { permission: 'read', reads: true, run: (c) => personalDetails(c) },
  addPersonalDetail: {
    permission: 'configure',
    run: (c, a) => addPersonalDetail(c, str(a, 'key')),
  },
};
