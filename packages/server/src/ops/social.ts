import {
  addGoogleLeadForm,
  addMetaLeadForm,
  approveReviewAnswer,
  checkAdList,
  connectSocial,
  consentCoversAds,
  deleteReview,
  disconnectSocial,
  draftReviewAnswer,
  exportAdList,
  getAdConsent,
  getContentApproval,
  getEmailPicture,
  getRelayConnection,
  getReviewSettings,
  publishReviews,
  relayCan,
  reviewSnippet,
  showReview,
  getSocialPost,
  INBOX_NETWORKS,
  isSamError,
  keepsReviewEmails,
  letSamPost,
  listLeadForms,
  listReviews,
  marketingApprovalOn,
  markReviewAnswered,
  metaLeadForms,
  relayPublicBaseUrl,
  removeLeadForm,
  replyToSocial,
  samPostBlocker,
  saveReview,
  setAdConsent,
  setConsentCoversAds,
  setKeepReviewEmails,
  setSocialInbox,
  socialAccounts,
  socialAnswering,
  updateLeadForm,
  type Ctx,
} from '@sam/core';
import { z } from 'zod';
import type { AppOptions } from '../api.js';
import { as, bool, checked, goLive, modelOf, obj, optStr, str, type Operation } from '../opkit.js';

const net = (options: AppOptions) => (options.fetch === undefined ? {} : { fetch: options.fetch });
const network = (a: Record<string, unknown>) =>
  checked(
    z.enum(['bluesky', 'mastodon', 'facebook', 'instagram', 'telegram']),
    a.network,
    'network',
  );

/** Why SAM can't put this post up itself, or null. */
function blockerOf(c: Ctx, id: string): string | null {
  try {
    return samPostBlocker(c, getSocialPost(c, id));
  } catch (error) {
    if (isSamError(error, 'CONFLICT') || isSamError(error, 'VALIDATION')) return error.message;
    throw error;
  }
}

/** Social networks, forms in advertisements, reviews and advertising lists. */
export const socialOps: Record<string, Operation> = {
  // ---- Accounts ----
  socialAccounts: {
    permission: 'read',
    reads: true,
    run: (c) => ({ accounts: socialAccounts(c), relay: getRelayConnection(c) !== null }),
  },
  connectSocial: {
    permission: 'configure',
    run: (c, a, { options }) => connectSocial(c, a.network, obj(a, 'keys'), net(options)),
  },
  disconnectSocial: {
    permission: 'configure',
    run: (c, a) => disconnectSocial(c, network(a)),
  },
  setSocialInbox: {
    permission: 'configure',
    run: (c, a) => {
      setSocialInbox(c, checked(z.enum(INBOX_NETWORKS), a.network, 'network'), bool(a, 'on'));
      return socialAccounts(c);
    },
  },

  // ---- Posts ----
  /** What the calendar needs to put one post up, by SAM or by hand. */
  socialPostTools: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const post = getSocialPost(c, str(a, 'id'));
      const picture = post.pictureId === null ? null : getEmailPicture(c, post.pictureId);
      return {
        post,
        blocker: post.status === 'posted' ? null : blockerOf(c, post.id),
        needsApproval:
          marketingApprovalOn(c) && getContentApproval(c, 'post', post.id).status !== 'approved',
        picture:
          picture === null
            ? null
            : {
                name: picture.name,
                url: `data:${picture.mime};base64,${picture.data.toString('base64')}`,
              },
      };
    },
  },
  letSamPost: {
    permission: 'write',
    run: (c, a) => letSamPost(c, str(a, 'id'), bool(a, 'on')),
  },

  // ---- The team inbox ----
  socialAnswering: {
    permission: 'read',
    reads: true,
    run: (c, a) => socialAnswering(c, str(a, 'id')),
  },
  replyToSocial: {
    permission: 'write',
    run: (c, a, { options }) => replyToSocial(c, str(a, 'id'), as(obj(a, 'reply')), net(options)),
  },

  // ---- Forms in advertisements ----
  leadForms: {
    permission: 'configure',
    reads: true,
    run: (c) => {
      const conn = getRelayConnection(c);
      return {
        forms: listLeadForms(c),
        /** Google needs an address on the internet, so there is none without the relay. */
        address: conn === null ? null : `${relayPublicBaseUrl(conn)}/hooks/`,
        facebook: socialAccounts(c).some((x) => x.network === 'facebook'),
      };
    },
  },
  addGoogleLeadForm: {
    permission: 'configure',
    run: (c, a) => addGoogleLeadForm(c, { name: str(a, 'name') }),
  },
  metaLeadForms: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => metaLeadForms(c, net(options)),
  },
  addMetaLeadForm: {
    permission: 'configure',
    run: (c, a, { options }) => addMetaLeadForm(c, str(a, 'remoteId'), net(options)),
  },
  updateLeadForm: {
    permission: 'configure',
    run: (c, a) => updateLeadForm(c, str(a, 'id'), as(obj(a, 'form'))),
  },
  removeLeadForm: {
    permission: 'configure',
    run: (c, a) => {
      removeLeadForm(c, str(a, 'id'));
    },
  },

  // ---- Reviews ----
  reviews: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      reviews: listReviews(c),
      page: getReviewSettings(c)?.url ?? null,
      fromEmails: keepsReviewEmails(c),
      snippet: reviewSnippet(c),
      relayCan: relayCan(c, 'reviews'),
    }),
  },
  saveReview: {
    permission: 'write',
    run: async (c, a) => {
      const r = saveReview(c, as(obj(a, 'review')), optStr(a, 'id'));
      if (r.shown) await goLive(c, (x) => publishReviews(x));
      return r;
    },
  },
  showReview: {
    permission: 'configure',
    run: async (c, a) => {
      showReview(c, str(a, 'id'), bool(a, 'on'));
      await goLive(c, (x) => publishReviews(x));
    },
  },
  deleteReview: {
    permission: 'write',
    run: async (c, a) => {
      deleteReview(c, str(a, 'id'));
      await goLive(c, (x) => publishReviews(x));
    },
  },
  draftReviewAnswer: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => draftReviewAnswer(c, modelOf(options), str(a, 'id')),
  },
  approveReviewAnswer: {
    permission: 'write',
    run: (c, a, { user }) => approveReviewAnswer(c, user, str(a, 'id'), str(a, 'answer')),
  },
  markReviewAnswered: { permission: 'write', run: (c, a) => markReviewAnswered(c, str(a, 'id')) },
  setKeepReviewEmails: {
    permission: 'configure',
    run: (c, a) => ({ on: setKeepReviewEmails(c, bool(a, 'on')) }),
  },

  // ---- Advertising lists ----
  adConsent: {
    permission: 'read',
    reads: true,
    run: (c, a) => getAdConsent(c, str(a, 'contactId')),
  },
  setAdConsent: {
    permission: 'write',
    run: (c, a, { user }) =>
      setAdConsent(c, str(a, 'contactId'), {
        ...{ agreed: bool(a, 'agreed'), words: str(a, 'words') },
        source: `written down by ${user.name}`.slice(0, 200),
      }),
  },
  consentCoversAds: { permission: 'read', reads: true, run: (c) => consentCoversAds(c) },
  setConsentCoversAds: {
    permission: 'configure',
    run: (c, a) => setConsentCoversAds(c, a.words === null ? null : str(a, 'words')),
  },
  checkAdList: {
    permission: 'configure',
    reads: true,
    run: (c, a) => checkAdList(c, as(obj(a, 'list'))),
  },
  exportAdList: {
    permission: 'configure',
    run: (c, a) => exportAdList(c, as(obj(a, 'list'))),
  },
};
