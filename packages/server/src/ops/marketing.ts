import { z } from 'zod';
import {
  campaignPosts,
  composeEmail,
  createForm,
  campaignAdvice,
  campaignResults,
  createCampaign,
  createLandingPage,
  createPlannedCampaign,
  explainCampaign,
  planCampaign,
  pageFromWords,
  deleteCampaign,
  getCampaign,
  listCampaigns,
  setCampaignWorkflow,
  updateCampaign,
  createTrackingLink,
  deleteTrackingLink,
  listTrackingLinks,
  seoCheck,
  contactTopics,
  createTemplate,
  createTopic,
  deleteTopic,
  listTopics,
  saveTopicChoices,
  createWorkflow,
  deleteLandingPage,
  deleteTemplate,
  emailHealth,
  emailResults,
  SEND_AGAIN_STEP,
  unopenedRecipients,
  enrollContact,
  formEmbedHtml,
  getForm,
  getLandingPage,
  getRelayConnection,
  getSegment,
  getSettings,
  getTemplate,
  isSamError,
  landingPageStats,
  landingPageUrl,
  listForms,
  listLandingPages,
  listMessages,
  noteSentText,
  publishLandingPages,
  relayPublicBaseUrl,
  renderBody,
  addEmailPicture,
  getBrandKit,
  pictureDataUrl,
  saveBrandKit,
  sendTestEmail,
  templateFileRemover,
  renderLandingPage,
  RetryLater,
  SamError,
  segmentMembers,
  sendEmail,
  sendSms,
  sendSurvey,
  setFormArchived,
  setLandingPagePublished,
  setWorkflowStatus,
  surveyResults,
  deleteOwnSurvey,
  listOwnSurveys,
  ownSurveyResults,
  publishOwnSurveys,
  saveOwnSurvey,
  sendOwnSurvey,
  templateFields,
  updateForm,
  updateLandingPage,
  updateTemplate,
  approveSubject,
  bestTimeSummary,
  sampleContent,
  emailContent,
  getContact,
  usualHour,
  conditionWords,
  decideContentApproval,
  emailApprovalBlocker,
  endPageTest,
  getContentApproval,
  listPageTests,
  marketingApprovalOn,
  pendingContentApprovals,
  popupSnippet,
  publishPopups,
  publishFormStates,
  relayCan,
  formState,
  requestContentApproval,
  setMarketingApproval,
  startPageTest,
  cancelGathering,
  createGathering,
  deleteGathering,
  getGathering,
  inviteGuests,
  listGatherings,
  listGuests,
  markGuest,
  removeGuest,
  signUpGuest,
  updateGathering,
  type ContentKind,
  type Ctx,
  type EmailTransport,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, checked, goLive, modelOf, obj, optStr, str, type Operation } from '../opkit.js';
import { aboutArg, aboutFor } from './emailMarketing.js';

export function emailTransport(options: AppOptions): EmailTransport {
  const email = options.channels?.email;
  if (email === undefined) {
    throw new SamError('CONFLICT', 'Connect your mailbox in Settings > Connections first');
  }
  return email;
}

/** Where people reach forms and pages: the relay, else the business's own address. */
function publicBase(c: Ctx): string | null {
  const conn = getRelayConnection(c);
  if (conn !== null) return relayPublicBaseUrl(conn);
  return getSettings(c)?.publicBaseUrl ?? null;
}

const MAX_CAMPAIGN = 5000;

/** Stops a send right away when the email still needs an admin's yes (core would hold it). */
function checkApproved(c: Ctx, templateId: string): void {
  const blocker = emailApprovalBlocker(c, templateId);
  if (blocker !== null) throw new SamError('CONFLICT', blocker);
}

const contentKind = (a: Record<string, unknown>): ContentKind =>
  checked(z.enum(['email', 'page', 'post']), a.kind, 'kind of content');

/** Puts a form's pop-up on the relay after a change, if it has or had one. */
/** Tells the website at once when a form closes, opens again or gets a limit. */
const formsLive = (c: Ctx) => goLive(c, (x) => publishFormStates(x));

async function popupLive(c: Ctx, had: boolean, has: boolean): Promise<void> {
  if (had || has) await goLive(c, (x) => publishPopups(x));
}

/** An automation step that sends an email, optionally with its own subject line. */
const sendStep = (
  id: string,
  templateId: string,
  subject?: string,
  timing: Record<string, unknown> = {},
) => ({
  id,
  type: 'action',
  action: 'send_email',
  params: { templateId, ...(subject === undefined ? {} : { subject }), ...timing },
  next: null,
});

const campaignOptions = z
  .object({
    templateId: z.string(),
    segmentId: z.string(),
    /** Send later: everyone in the list now waits until this time. */
    sendAt: z.iso.datetime({ offset: true }).optional(),
    /** A second subject line to test against the email's own. */
    subjectB: z.string().trim().min(1).max(300).optional(),
    /** Or up to three of them, each tested against the email's own. */
    subjects: z.array(z.string().trim().min(1).max(300)).max(3).optional(),
    /** Send to each person at the hour they usually read, within a day of the send time. */
    bestTime: z.boolean().optional(),
    /** How much of the list gets the test (half each); the rest get the winner. 100 = no winner step. */
    testPercent: z.number().int().min(10).max(100).multipleOf(2).optional(),
    /** How long to wait for opens before sending the winner to the rest. */
    pickAfterHours: z.number().int().min(1).max(72).optional(),
    /** The campaign the send belongs to. */
    campaignId: z.string().min(1).optional(),
  })
  .strict();

/** The other subject lines of a test. */
const otherSubjects = (o: z.infer<typeof campaignOptions>): string[] => [
  ...(o.subjectB === undefined ? [] : [o.subjectB]),
  ...(o.subjects ?? []),
];

/**
 * The automation behind a campaign: optionally a wait until the send time, then either one
 * send, or a test of two to four subject lines on part of the list with the winner (most
 * opens after a few hours) going to everyone else.
 */
function campaignFlow(
  c: Ctx,
  templateId: string,
  subjectA: string,
  o: z.infer<typeof campaignOptions>,
): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [];
  const others = otherSubjects(o);
  const test = o.testPercent ?? 20;
  if (o.bestTime === true && others.length > 0 && test < 100) {
    throw new SamError(
      'VALIDATION',
      'Best time spreads an email over a day, so it can’t wait for a winning subject line. Test on everyone, or turn best time off',
    );
  }
  const timing: Record<string, unknown> =
    o.bestTime === true
      ? { bestTimeAfter: o.sendAt ?? c.now().toISOString(), usualHour: usualHour(c).hour }
      : {};
  let entry = 'send';
  if (o.sendAt !== undefined) {
    const minutes = Math.ceil((new Date(o.sendAt).getTime() - c.now().getTime()) / 60_000);
    if (minutes < 1) throw new SamError('VALIDATION', 'Choose a send time in the future');
    if (minutes > 60 * 24 * 60) {
      throw new SamError('VALIDATION', 'A campaign can be planned up to 60 days ahead');
    }
    nodes.push({ id: 'later', type: 'wait', duration: { minutes }, next: 'send' });
    entry = 'later';
  }
  if (others.length === 0) {
    nodes.push(sendStep('send', templateId, undefined, timing));
    return { trigger: { type: 'manual' }, entry, nodes };
  }
  const versions = [subjectA, ...others].map((subject, i) => ({
    id: 'abcde'.charAt(i),
    label: 'ABCDE'.charAt(i),
    subject,
  }));
  // An equal share each. With a winner, what doesn't divide evenly waits with the rest.
  const share = Math.floor(test / versions.length);
  const over = test === 100 ? 100 - share * versions.length : 0;
  const rest = test === 100 ? 0 : 100 - share * versions.length;
  nodes.push(
    {
      id: 'send',
      type: 'split',
      label: 'A/B test of the subject line',
      branches: [
        ...versions.map((v, i) => ({
          label: v.label,
          weight: share + (i < over ? 1 : 0),
          next: v.id,
        })),
        ...(rest === 0 ? [] : [{ label: 'Winner', weight: rest, next: 'wait' }]),
      ],
    },
    ...versions.map((v) => sendStep(v.id, templateId, v.subject, timing)),
  );
  if (rest > 0) {
    nodes.push(
      { id: 'wait', type: 'wait', duration: { hours: o.pickAfterHours ?? 4 }, next: 'winner' },
      {
        id: 'winner',
        type: 'action',
        action: 'send_email',
        params: { templateId, bestOf: versions.map((v) => v.subject) },
        next: null,
      },
    );
  }
  return { trigger: { type: 'manual' }, entry, nodes };
}

/** Sends to these people through an automation of its own, so the hourly limit, consent and
 * quiet sending are handled the same way as any automation. */
function startSend(
  c: Ctx,
  env: Parameters<Operation['run']>[2],
  send: {
    title: string;
    at: Date;
    definition: Record<string, unknown>;
    contactIds: string[];
    campaignId?: string | undefined;
  },
) {
  const stamp = send.at.toISOString().slice(0, 16).replace('T', ' ');
  const base = send.title.slice(0, 70);
  let name = `${base} (${stamp})`;
  for (
    let n = 2;
    c.db.prepare('SELECT 1 FROM workflows WHERE name = ?').get(name) !== undefined;
    n += 1
  )
    name = `${base} (${stamp}, ${String(n)})`;
  const wf = createWorkflow(c, env.registry, { name, definition: send.definition });
  if (send.campaignId !== undefined) setCampaignWorkflow(c, send.campaignId, wf.id, true);
  setWorkflowStatus(c, env.registry, wf.id, 'active', 'A send, not an automation someone built');
  let enrolled = 0;
  let skipped = 0;
  for (const id of send.contactIds) {
    try {
      enrollContact(c, wf.id, id);
      enrolled += 1;
    } catch (error) {
      if (!isSamError(error)) throw error;
      skipped += 1;
    }
  }
  return { workflowId: wf.id, enrolled, skipped };
}

/** Everyone on a list, as many as one send may go to. */
function listPeople(c: Ctx, segmentId: string): string[] {
  const people: string[] = [];
  let after: string | undefined;
  do {
    const page = segmentMembers(c, segmentId, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
    people.push(...page.items.map((p) => p.id));
    after = page.nextCursor ?? undefined;
  } while (after !== undefined && people.length < MAX_CAMPAIGN);
  return people.slice(0, MAX_CAMPAIGN);
}

/** Emails a template to everyone in a list. */
function sendCampaign(c: Ctx, a: Record<string, unknown>, env: Parameters<Operation['run']>[2]) {
  const template = getTemplate(c, str(a, 'templateId'));
  const segment = getSegment(c, str(a, 'segmentId'));
  emailTransport(env.options);
  const people = listPeople(c, segment.id);
  if (people.length === 0) throw new SamError('VALIDATION', `Nobody is in "${segment.name}" yet`);
  const o = checked(campaignOptions, a, 'campaign');
  checkApproved(c, template.id);
  const others = otherSubjects(o);
  if (new Set([template.subject, ...others]).size <= others.length) {
    throw new SamError('VALIDATION', 'Each subject line in a test must be different');
  }
  for (const subject of others) approveSubject(c, env.user, template.id, subject);
  return startSend(c, env, {
    title: `Email "${template.name}" to ${segment.name}`,
    at: o.sendAt === undefined ? c.now() : new Date(o.sendAt),
    definition: campaignFlow(c, template.id, template.subject, o),
    contactIds: people,
    campaignId: o.campaignId,
  });
}

const sendAgainInput = z
  .object({ templateId: z.string().min(1), subject: z.string().trim().min(1).max(300) })
  .strict();

/** Emails a template once more, with a new subject, to those who got it but didn't open it. */
function sendAgain(c: Ctx, a: Record<string, unknown>, env: Parameters<Operation['run']>[2]) {
  const v = checked(sendAgainInput, a, 'second send');
  const template = getTemplate(c, v.templateId);
  emailTransport(env.options);
  const contactIds = unopenedRecipients(c, template.id).slice(0, MAX_CAMPAIGN);
  if (contactIds.length === 0) {
    throw new SamError('VALIDATION', 'There is nobody to send this to again right now');
  }
  checkApproved(c, template.id);
  approveSubject(c, env.user, template.id, v.subject);
  return startSend(c, env, {
    title: `Email "${template.name}" again`,
    at: c.now(),
    definition: {
      trigger: { type: 'manual' },
      entry: SEND_AGAIN_STEP,
      nodes: [sendStep(SEND_AGAIN_STEP, template.id, v.subject)],
    },
    contactIds,
  });
}

/** Copies and files for an email to one person. */
const oneToOne = z.object({
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  fileIds: z.array(z.string().min(1)).max(20).optional(),
});

const surveyKind = z.enum(['csat', 'nps']);
const textInput = z
  .object({
    contactId: z.string().min(1),
    text: z.string().trim().min(1).max(1600),
    via: z.enum(['sms', 'whatsapp']).optional(),
    marketing: z.boolean().optional(),
  })
  .strict();

/** A text or WhatsApp message to one person, typed by someone on the team. */
async function sendText(c: Ctx, a: Record<string, unknown>, env: Parameters<Operation['run']>[2]) {
  const sms = env.options.channels?.sms;
  if (sms === undefined) {
    throw new SamError('CONFLICT', 'Connect Twilio in Settings > Connections first');
  }
  const v = checked(textInput, a, 'text');
  try {
    const sent = await sendSms(c, sms, {
      contactId: v.contactId,
      text: v.text,
      kind: v.marketing === true ? 'marketing' : 'transactional',
      ...(v.via === undefined ? {} : { via: v.via }),
    });
    noteSentText(c, sent);
    return sent;
  } catch (error) {
    if (error instanceof RetryLater) {
      throw new SamError(
        'CONFLICT',
        `It's night-time for your customers, so marketing texts wait until ${error.retryAt.toISOString().slice(11, 16)} UTC. Try then.`,
      );
    }
    throw error;
  }
}

/** Email templates and sending, forms, landing pages and surveys. */
export const marketingOps: Record<string, Operation> = {
  // ---- Emails ----
  templateFields: { permission: 'read', reads: true, run: (c) => templateFields(c) },
  template: { permission: 'read', reads: true, run: (c, a) => getTemplate(c, str(a, 'id')) },
  emailResults: {
    permission: 'read',
    reads: true,
    run: (c, a) => emailResults(c, str(a, 'id')),
  },
  emailHealth: { permission: 'read', reads: true, run: (c) => emailHealth(c) },
  unopenedCount: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      people: Math.min(unopenedRecipients(c, str(a, 'templateId')).length, MAX_CAMPAIGN),
    }),
  },
  sendAgain: { permission: 'write', run: sendAgain },
  bestTimes: {
    permission: 'read',
    reads: true,
    run: (c, a) => bestTimeSummary(c, listPeople(c, str(a, 'segmentId'))),
  },
  emailTopics: { permission: 'read', reads: true, run: (c) => listTopics(c) },
  createEmailTopic: { permission: 'write', run: (c, a) => createTopic(c, as(obj(a, 'topic'))) },
  deleteEmailTopic: {
    permission: 'write',
    run: (c, a) => {
      deleteTopic(c, str(a, 'key'));
    },
  },
  contactTopics: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactTopics(c, str(a, 'contactId')),
  },
  saveContactTopics: {
    permission: 'write',
    run: (c, a) => {
      const wanted = a.wanted;
      if (!Array.isArray(wanted) || wanted.some((w) => typeof w !== 'string')) {
        throw new SamError('VALIDATION', '"wanted" must be a list of topics');
      }
      saveTopicChoices(c, str(a, 'contactId'), wanted as string[], 'team');
      return contactTopics(c, str(a, 'contactId'));
    },
  },
  createTemplate: { permission: 'write', run: (c, a) => createTemplate(c, as(obj(a, 'template'))) },
  updateTemplate: {
    permission: 'write',
    run: (c, a) => updateTemplate(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteTemplate: {
    permission: 'write',
    run: (c, a, { options }) => {
      const removeFiles = templateFileRemover(c, options.workspace, str(a, 'id'));
      deleteTemplate(c, str(a, 'id'));
      removeFiles();
    },
  },
  renderEmail: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      html: renderBody(
        sampleContent(c, typeof a.body === 'string' ? a.body.slice(0, 100_000) : ''),
        undefined,
        {
          picture: (id) => pictureDataUrl(c, id),
          condition: (x) => conditionWords(c, x),
        },
      ).html,
    }),
  },
  addEmailPicture: { permission: 'write', run: (c, a) => addEmailPicture(c, a) },
  emailPicture: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({ url: pictureDataUrl(c, str(a, 'id')) }),
  },
  brandKit: { permission: 'read', reads: true, run: (c) => getBrandKit(c) },
  saveBrandKit: { permission: 'write', run: (c, a) => saveBrandKit(c, obj(a, 'brand')) },
  sendTestEmail: {
    permission: 'write',
    run: (c, a, { options }) => sendTestEmail(c, emailTransport(options), a),
  },
  previewEmail: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => {
      const contactId = str(a, 'contactId');
      const t = getTemplate(c, str(a, 'templateId'));
      const business = getSettings(c)?.businessName ?? '';
      const content = emailContent(c, t, getContact(c, contactId), business, aboutArg(a));
      const e = composeEmail(c, t.id, contactId, 'preview', undefined, {
        signatureOf: user.id,
        content,
      });
      return {
        from: e.from,
        to: e.to,
        subject: e.subject,
        text: e.text,
        // Which deal and ticket it uses, and why it would not go to them.
        deal: content.deal,
        ticket: content.ticket,
        problem: content.problem,
      };
    },
  },
  sendEmail: {
    permission: 'write',
    run: async (c, a, { options, user }) => {
      const templateId = str(a, 'templateId');
      const contactId = str(a, 'contactId');
      const email = emailTransport(options);
      checkApproved(c, templateId);
      return sendEmail(c, email, {
        ...checked(oneToOne, { cc: a.cc, bcc: a.bcc, fileIds: a.fileIds }, 'email'),
        contactId,
        templateId,
        about: await aboutFor(c, user, templateId, contactId, aboutArg(a)),
        signatureOf: user.id,
        sendAs: { userId: user.id },
        workspace: options.workspace,
      });
    },
  },
  sendCampaign: { permission: 'write', run: sendCampaign },
  sendText: { permission: 'write', run: sendText },
  messages: {
    permission: 'read',
    reads: true,
    run: (c, a) => listMessages(c, str(a, 'contactId')),
  },

  // ---- Forms ----
  forms: {
    permission: 'read',
    reads: true,
    run: (c, a) => listForms(c, { includeArchived: a.includeArchived === true }),
  },
  form: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const form = getForm(c, str(a, 'id'));
      const base = publicBase(c);
      return {
        form,
        state: formState(c, form),
        address: base === null ? null : `${base.replace(/\/+$/, '')}/f/${form.id}`,
        embed: base === null ? null : formEmbedHtml(form, base, { files: relayCan(c, 'files') }),
        takesFiles: relayCan(c, 'files'),
        popupCode: popupSnippet(c, form.id),
      };
    },
  },
  createForm: {
    permission: 'write',
    run: async (c, a) => {
      const form = createForm(c, as(obj(a, 'form')));
      await popupLive(c, false, form.popup !== null);
      await formsLive(c);
      return form;
    },
  },
  updateForm: {
    permission: 'write',
    run: async (c, a) => {
      const had = getForm(c, str(a, 'id')).popup !== null;
      const form = updateForm(c, str(a, 'id'), as(obj(a, 'patch')));
      await popupLive(c, had, form.popup !== null);
      await formsLive(c);
      return form;
    },
  },
  archiveForm: {
    permission: 'write',
    run: async (c, a) => {
      const form = setFormArchived(c, str(a, 'id'), bool(a, 'archived'));
      await popupLive(c, false, form.popup !== null);
      await formsLive(c);
      return form;
    },
  },

  // ---- Landing pages ----
  landingPages: {
    permission: 'read',
    reads: true,
    run: (c) =>
      listLandingPages(c).map((p) => ({
        ...p,
        url: landingPageUrl(c, p),
        stats: landingPageStats(c, p.id),
      })),
  },
  landingPage: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const page = getLandingPage(c, str(a, 'id'));
      const base = publicBase(c) ?? 'https://example.invalid';
      return {
        page,
        tests: listPageTests(c, page.id).map((t) => ({
          ...t,
          html: renderLandingPage(c, { slug: page.slug, blocks: t.blocks }, base),
        })),
        url: landingPageUrl(c, page),
        stats: landingPageStats(c, page.id),
        seo: seoCheck(c, page.id),
        html: renderLandingPage(c, page, base),
      };
    },
  },
  pageFromWords: {
    permission: 'write',
    run: (c, a, { options }) => pageFromWords(c, modelOf(options), as(obj(a, 'ask'))),
  },
  createLandingPage: {
    permission: 'write',
    run: (c, a) => createLandingPage(c, as(obj(a, 'page'))),
  },
  updateLandingPage: {
    permission: 'write',
    run: (c, a) => updateLandingPage(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  publishLandingPage: {
    permission: 'write',
    run: async (c, a) => {
      const page = setLandingPagePublished(c, str(a, 'id'), bool(a, 'published'));
      const live = await goLive(c, (x) => publishLandingPages(x));
      return { page, live };
    },
  },
  deleteLandingPage: {
    permission: 'write',
    run: (c, a) => {
      deleteLandingPage(c, str(a, 'id'));
    },
  },

  startPageTest: {
    permission: 'write',
    run: async (c, a) => {
      const test = startPageTest(c, str(a, 'id'), as(obj(a, 'version')));
      return { test, live: await goLive(c, (x) => publishLandingPages(x)) };
    },
  },
  endPageTest: {
    permission: 'write',
    run: async (c, a) => {
      const page = endPageTest(c, str(a, 'id'), checked(z.enum(['a', 'b']), a.keep, 'version'));
      return { page, live: await goLive(c, (x) => publishLandingPages(x)) };
    },
  },

  // ---- Approve before publishing ----
  marketingApprovals: {
    permission: 'read',
    reads: true,
    run: (c) => ({ on: marketingApprovalOn(c), items: pendingContentApprovals(c) }),
  },
  contentApproval: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      on: marketingApprovalOn(c),
      ...getContentApproval(c, contentKind(a), str(a, 'id')),
    }),
  },
  setMarketingApproval: {
    permission: 'configure',
    run: async (c, a, { user }) => {
      const set = setMarketingApproval(c, user, bool(a, 'on'));
      // Turned off: changes that were waiting for a yes go live.
      await goLive(c, (x) => publishLandingPages(x));
      return set;
    },
  },
  requestContentApproval: {
    permission: 'write',
    run: (c, a, { user }) => requestContentApproval(c, user, contentKind(a), str(a, 'id')),
  },
  decideContentApproval: {
    permission: 'configure',
    run: async (c, a, { user }) => {
      const kind = contentKind(a);
      const { decision, note, updatedAt } = a;
      const done = decideContentApproval(
        c,
        user,
        kind,
        str(a, 'id'),
        as({ decision, note, updatedAt }),
      );
      if (kind === 'page') await goLive(c, (x) => publishLandingPages(x));
      return done;
    },
  },

  // ---- Events people sign up for ----
  gatherings: { permission: 'read', reads: true, run: (c) => listGatherings(c) },
  gathering: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      gathering: getGathering(c, str(a, 'id')),
      guests: listGuests(c, str(a, 'id')),
    }),
  },
  createGathering: {
    permission: 'write',
    run: (c, a) => createGathering(c, as(obj(a, 'gathering'))),
  },
  updateGathering: {
    permission: 'write',
    run: (c, a) => updateGathering(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  cancelGathering: { permission: 'write', run: (c, a) => cancelGathering(c, str(a, 'id')) },
  deleteGathering: {
    permission: 'write',
    run: (c, a) => {
      deleteGathering(c, str(a, 'id'));
    },
  },
  inviteGuests: {
    permission: 'write',
    run: (c, a) => inviteGuests(c, str(a, 'id'), as(a.contactIds)),
  },
  signUpGuest: {
    permission: 'write',
    run: (c, a) => ({ status: signUpGuest(c, str(a, 'id'), str(a, 'contactId')) }),
  },
  markGuest: {
    permission: 'write',
    run: (c, a) => {
      markGuest(c, str(a, 'id'), str(a, 'contactId'), as(a.status));
    },
  },
  removeGuest: {
    permission: 'write',
    run: (c, a) => {
      removeGuest(c, str(a, 'id'), str(a, 'contactId'));
    },
  },

  // ---- Campaigns ----
  campaigns: {
    permission: 'read',
    reads: true,
    run: (c) => listCampaigns(c).map((x) => ({ ...x, results: campaignResults(c, x.id) })),
  },
  campaign: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const campaign = getCampaign(c, str(a, 'id'));
      const names = c.db
        .prepare(
          `SELECT w.id, w.name, w.status FROM workflows w JOIN campaign_workflows cw
           ON cw.workflow_id = w.id WHERE cw.campaign_id = ? ORDER BY w.name`,
        )
        .all(campaign.id) as { id: string; name: string; status: string }[];
      return {
        campaign,
        workflows: names,
        results: campaignResults(c, campaign.id),
        social: campaignPosts(c, campaign.id),
      };
    },
  },
  campaignAdvice: {
    permission: 'read',
    reads: true,
    run: (c, a) => campaignAdvice(c, str(a, 'id')),
  },
  explainCampaign: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => explainCampaign(c, modelOf(options), str(a, 'id')),
  },
  planCampaign: {
    permission: 'write',
    reads: true,
    run: (c, a, { options }) => planCampaign(c, modelOf(options), as(obj(a, 'plan'))),
  },
  createPlannedCampaign: {
    permission: 'write',
    run: (c, a) => createPlannedCampaign(c, as(obj(a, 'plan'))),
  },
  createCampaign: {
    permission: 'write',
    run: (c, a) => createCampaign(c, as(obj(a, 'campaign'))),
  },
  updateCampaign: {
    permission: 'write',
    run: (c, a) => updateCampaign(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteCampaign: {
    permission: 'write',
    run: (c, a) => {
      deleteCampaign(c, str(a, 'id'));
    },
  },
  setCampaignWorkflow: {
    permission: 'write',
    run: (c, a) =>
      setCampaignWorkflow(c, str(a, 'id'), str(a, 'workflowId'), bool(a, 'inCampaign')),
  },

  // ---- Tracking links ----
  trackingLinks: { permission: 'read', reads: true, run: (c) => listTrackingLinks(c) },
  createTrackingLink: {
    permission: 'write',
    run: (c, a) => createTrackingLink(c, as(obj(a, 'link'))),
  },
  deleteTrackingLink: {
    permission: 'write',
    run: (c, a) => {
      deleteTrackingLink(c, str(a, 'id'));
    },
  },

  // ---- Surveys ----
  ownSurveys: { permission: 'read', reads: true, run: (c) => listOwnSurveys(c) },
  ownSurvey: { permission: 'read', reads: true, run: (c, a) => ownSurveyResults(c, str(a, 'id')) },
  saveOwnSurvey: {
    permission: 'write',
    run: async (c, a) => {
      const saved = saveOwnSurvey(c, as(obj(a, 'survey')), optStr(a, 'id'));
      await goLive(c, (x) => publishOwnSurveys(x));
      return saved;
    },
  },
  deleteOwnSurvey: {
    permission: 'write',
    run: async (c, a) => {
      deleteOwnSurvey(c, str(a, 'id'));
      await goLive(c, (x) => publishOwnSurveys(x));
    },
  },
  sendOwnSurvey: {
    permission: 'write',
    run: (c, a, { options }) =>
      sendOwnSurvey(c, emailTransport(options), str(a, 'id'), str(a, 'contactId')),
  },
  surveyResults: {
    permission: 'read',
    reads: true,
    run: (c) => ({ csat: surveyResults(c, 'csat'), nps: surveyResults(c, 'nps') }),
  },
  sendSurvey: {
    permission: 'write',
    run: (c, a, { options }) =>
      sendSurvey(c, emailTransport(options), {
        contactId: str(a, 'contactId'),
        survey: checked(surveyKind, a.survey, 'survey'),
      }),
  },
};
