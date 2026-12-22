import {
  campaignTemplates,
  changeTextCampaign,
  deleteTextCampaign,
  dropHeldText,
  fileKind,
  getAgeCheck,
  getSmsAccount,
  getTextCampaign,
  heldTexts,
  keepBirthDates,
  keepHeldText,
  keepsBirthDates,
  listTextCampaigns,
  previewTextCampaign,
  readTextFile,
  recordAge,
  removeAgeCheck,
  replyToText,
  SamError,
  saveTextCampaign,
  saveTextPrices,
  startTextCampaign,
  textCampaignResults,
  textDetails,
  textPrices,
  type SmsTransport,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, checked, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';
import { z } from 'zod';

function transport(options: AppOptions): SmsTransport {
  const sms = options.channels?.sms;
  if (sms === undefined) {
    throw new SamError('CONFLICT', 'Connect Twilio in Settings > Connections first');
  }
  return sms;
}

/** Texts to a whole list, texts in the team inbox, and the age question. */
export const textOps: Record<string, Operation> = {
  textCampaigns: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      campaigns: listTextCampaigns(c),
      prices: textPrices(c),
      connected: getSmsAccount(c) !== null,
      keepsBirthDates: keepsBirthDates(c),
    }),
  },
  textCampaign: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const campaign = getTextCampaign(c, str(a, 'id'));
      return campaign.status === 'draft'
        ? { campaign, preview: previewTextCampaign(c, campaign.id), results: null }
        : { campaign, preview: null, results: textCampaignResults(c, campaign.id) };
    },
  },
  saveTextCampaign: {
    permission: 'write',
    run: (c, a) => saveTextCampaign(c, as(obj(a, 'campaign')), optStr(a, 'id')),
  },
  deleteTextCampaign: {
    permission: 'write',
    run: (c, a) => {
      deleteTextCampaign(c, str(a, 'id'));
    },
  },
  startTextCampaign: {
    permission: 'write',
    run: (c, a, { options, user }) => startTextCampaign(c, transport(options), str(a, 'id'), user),
  },
  changeTextCampaign: {
    permission: 'write',
    run: (c, a) =>
      changeTextCampaign(
        c,
        str(a, 'id'),
        checked(z.enum(['pause', 'resume', 'stop']), a.what, 'change'),
      ),
  },
  /** Asks Twilio, so it is not a plain read. */
  whatsappTemplates: {
    permission: 'write',
    run: (_c, _a, { options }) => campaignTemplates(transport(options)),
  },
  saveTextPrices: {
    permission: 'configure',
    run: (c, a) => saveTextPrices(c, as(obj(a, 'prices'))),
  },

  // ---- The team inbox ----
  textDetails: { permission: 'read', reads: true, run: (c, a) => textDetails(c, str(a, 'id')) },
  replyToText: {
    permission: 'write',
    run: (c, a, { options }) =>
      replyToText(
        c,
        transport(options),
        str(a, 'id'),
        as(obj(a, 'reply')),
        options.workspace === undefined
          ? undefined
          : {
              workspace: options.workspace,
              ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            },
      ),
  },
  /** A picture someone texted, for showing in the conversation. */
  textFile: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const { bytes } = readTextFile(c, workspaceOf(options), str(a, 'id'));
      const kind = fileKind(bytes);
      const type = kind === 'pdf' ? 'application/pdf' : `image/${kind === 'jpg' ? 'jpeg' : kind}`;
      return { url: `data:${type};base64,${bytes.toString('base64')}`, picture: kind !== 'pdf' };
    },
  },
  heldTexts: { permission: 'read', reads: true, run: (c) => heldTexts(c) },
  keepHeldText: {
    permission: 'write',
    run: (c, a) => keepHeldText(c, str(a, 'id'), as(obj(a, 'who'))),
  },
  dropHeldText: {
    permission: 'write',
    run: (c, a) => {
      dropHeldText(c, str(a, 'id'));
    },
  },

  // ---- Age ----
  ageCheck: {
    permission: 'read',
    reads: true,
    run: (c, a) => getAgeCheck(c, str(a, 'contactId')),
  },
  recordAge: {
    permission: 'write',
    run: (c, a) => recordAge(c, str(a, 'contactId'), as(obj(a, 'age'))),
  },
  removeAgeCheck: {
    permission: 'write',
    run: (c, a) => {
      removeAgeCheck(c, str(a, 'contactId'));
    },
  },
  keepBirthDates: {
    permission: 'configure',
    run: (c, a) => {
      keepBirthDates(c, bool(a, 'on'));
    },
  },
};
