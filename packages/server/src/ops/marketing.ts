import { z } from 'zod';
import {
  composeEmail,
  createForm,
  campaignResults,
  createCampaign,
  createLandingPage,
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
  emailResults,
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
  publishLandingPages,
  relayPublicBaseUrl,
  renderBody,
  addEmailPicture,
  getBrandKit,
  pictureDataUrl,
  saveBrandKit,
  sendTestEmail,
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
  templateFields,
  updateForm,
  updateLandingPage,
  updateTemplate,
  type Contact,
  type Ctx,
  type EmailTransport,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, checked, goLive, obj, str, type Operation } from '../opkit.js';

function emailTransport(options: AppOptions): EmailTransport {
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

const campaignOptions = z
  .object({
    templateId: z.string(),
    segmentId: z.string(),
    /** Send later: everyone in the list now waits until this time. */
    sendAt: z.iso.datetime({ offset: true }).optional(),
    /** A second subject line to test against the email's own. */
    subjectB: z.string().trim().min(1).max(300).optional(),
    /** How much of the list gets the test (half each); the rest get the winner. 100 = no winner step. */
    testPercent: z.number().int().min(10).max(100).multipleOf(2).optional(),
    /** How long to wait for opens before sending the winner to the rest. */
    pickAfterHours: z.number().int().min(1).max(72).optional(),
    /** The campaign the send belongs to. */
    campaignId: z.string().min(1).optional(),
  })
  .strict();

/**
 * The automation behind a campaign: optionally a wait until the send time, then either one
 * send, or an A/B test of two subject lines on part of the list with the winner (most opens
 * after a few hours) going to everyone else.
 */
function campaignFlow(
  c: Ctx,
  templateId: string,
  subjectA: string,
  o: z.infer<typeof campaignOptions>,
): Record<string, unknown> {
  const nodes: Record<string, unknown>[] = [];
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
  const send = (id: string, subject?: string, next: string | null = null) => ({
    id,
    type: 'action',
    action: 'send_email',
    params: { templateId, ...(subject === undefined ? {} : { subject }) },
    next,
  });
  if (o.subjectB === undefined) {
    nodes.push(send('send'));
    return { trigger: { type: 'manual' }, entry, nodes };
  }
  const test = o.testPercent ?? 20;
  const half = test / 2;
  nodes.push(
    {
      id: 'send',
      type: 'split',
      label: 'A/B test of the subject line',
      branches: [
        { label: 'A', weight: half, next: 'a' },
        { label: 'B', weight: half, next: 'b' },
        ...(test === 100 ? [] : [{ label: 'Winner', weight: 100 - test, next: 'wait' }]),
      ],
    },
    send('a', subjectA),
    send('b', o.subjectB),
  );
  if (test < 100) {
    nodes.push(
      { id: 'wait', type: 'wait', duration: { hours: o.pickAfterHours ?? 4 }, next: 'winner' },
      {
        id: 'winner',
        type: 'action',
        action: 'send_email',
        params: { templateId, bestOf: [subjectA, o.subjectB] },
        next: null,
      },
    );
  }
  return { trigger: { type: 'manual' }, entry, nodes };
}

/** Emails a template to everyone in a list, through a one-step automation, so the hourly
 * limit, consent and quiet sending are handled the same way as any automation. */
function sendCampaign(c: Ctx, a: Record<string, unknown>, env: Parameters<Operation['run']>[2]) {
  const template = getTemplate(c, str(a, 'templateId'));
  const segment = getSegment(c, str(a, 'segmentId'));
  emailTransport(env.options);
  const people: Contact[] = [];
  let after: string | undefined;
  do {
    const page = segmentMembers(c, segment.id, {
      limit: 500,
      ...(after === undefined ? {} : { after }),
    });
    people.push(...page.items);
    after = page.nextCursor ?? undefined;
  } while (after !== undefined && people.length < MAX_CAMPAIGN);
  if (people.length === 0) throw new SamError('VALIDATION', `Nobody is in "${segment.name}" yet`);
  const o = checked(campaignOptions, a, 'campaign');
  const stamp = (o.sendAt === undefined ? c.now() : new Date(o.sendAt))
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ');
  const base = `Email "${template.name}" to ${segment.name}`.slice(0, 70);
  let name = `${base} (${stamp})`;
  for (
    let n = 2;
    c.db.prepare('SELECT 1 FROM workflows WHERE name = ?').get(name) !== undefined;
    n += 1
  )
    name = `${base} (${stamp}, ${String(n)})`;
  const wf = createWorkflow(c, env.registry, {
    name,
    definition: campaignFlow(c, template.id, template.subject, o),
  });
  if (o.campaignId !== undefined) setCampaignWorkflow(c, o.campaignId, wf.id, true);
  setWorkflowStatus(c, env.registry, wf.id, 'active');
  let enrolled = 0;
  let skipped = 0;
  for (const p of people.slice(0, MAX_CAMPAIGN)) {
    try {
      enrollContact(c, wf.id, p.id);
      enrolled += 1;
    } catch (error) {
      if (!isSamError(error)) throw error;
      skipped += 1;
    }
  }
  return { workflowId: wf.id, enrolled, skipped };
}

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
    return await sendSms(c, sms, {
      contactId: v.contactId,
      text: v.text,
      kind: v.marketing === true ? 'marketing' : 'transactional',
      ...(v.via === undefined ? {} : { via: v.via }),
    });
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
    run: (c, a) => {
      deleteTemplate(c, str(a, 'id'));
    },
  },
  renderEmail: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      html: renderBody(typeof a.body === 'string' ? a.body.slice(0, 100_000) : '', undefined, {
        picture: (id) => pictureDataUrl(c, id),
      }).html,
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
    run: (c, a) => {
      const e = composeEmail(c, str(a, 'templateId'), str(a, 'contactId'), 'preview');
      return { from: e.from, to: e.to, subject: e.subject, text: e.text };
    },
  },
  sendEmail: {
    permission: 'write',
    run: (c, a, { options }) =>
      sendEmail(c, emailTransport(options), {
        contactId: str(a, 'contactId'),
        templateId: str(a, 'templateId'),
      }),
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
        address: base === null ? null : `${base.replace(/\/+$/, '')}/f/${form.id}`,
        embed: base === null ? null : formEmbedHtml(form, base),
      };
    },
  },
  createForm: { permission: 'write', run: (c, a) => createForm(c, as(obj(a, 'form'))) },
  updateForm: {
    permission: 'write',
    run: (c, a) => updateForm(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  archiveForm: {
    permission: 'write',
    run: (c, a) => setFormArchived(c, str(a, 'id'), bool(a, 'archived')),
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
      return {
        page,
        url: landingPageUrl(c, page),
        stats: landingPageStats(c, page.id),
        seo: seoCheck(c, page.id),
        html: renderLandingPage(c, page, publicBase(c) ?? 'https://example.invalid'),
      };
    },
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
      return { campaign, workflows: names, results: campaignResults(c, campaign.id) };
    },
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
