import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import { suppress } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import {
  recordSurveyAnswer,
  sendSurvey,
  surveyFormHtml,
  surveyLink,
  surveyResults,
} from '../src/service/surveys.js';
import { createTicket } from '../src/service/tickets.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, type TestCtx } from './helpers.js';

function setup(publicBaseUrl: string | null = 'https://relay.example/s/site') {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    ...(publicBaseUrl === null ? {} : { publicBaseUrl }),
  });
  const ann = createContact(ctx, { email: 'ann@mail.example' });
  return { ctx, ann };
}

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'NONE';
  } catch (e) {
    return isSamError(e) ? e.code : 'OTHER';
  }
}

/** The answer token inside the email's links. */
const tokenOf = (e: OutgoingEmail | undefined) => /\/r\/([^?]+)\?s=/.exec(e?.text ?? '')?.[1] ?? '';

describe('sending surveys', () => {
  it('emails one link per score, once per key', async () => {
    const { ctx, ann } = setup();
    const box = mailbox();
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    const m = await sendSurvey(ctx, box, {
      contactId: ann.id,
      survey: 'csat',
      ticketId: t.id,
      idempotencyKey: 'k1',
    });
    expect(m.status).toBe('sent');
    const e = box.sent[0];
    expect(e?.subject).toBe('How satisfied are you with our help? (Bloom)');
    expect(e?.text.match(/https:\/\/relay\.example\/s\/site\/r\/\S+\?s=\d/g)).toHaveLength(5);
    expect(e?.html).toContain('?s=5');
    expect(surveyLink(ctx, tokenOf(e))).toMatchObject({ survey: 'csat', min: 1, max: 5 });
    expect(
      (await sendSurvey(ctx, box, { contactId: ann.id, survey: 'csat', idempotencyKey: 'k1' })).id,
    ).toBe(m.id);
    expect(box.sent).toHaveLength(1);
    await sendSurvey(ctx, box, {
      contactId: ann.id,
      survey: 'nps',
      question: 'Would you recommend Bloom?',
    });
    expect(box.sent[1]?.text.match(/\?s=\d+/g)).toHaveLength(11);
    expect(box.sent[1]?.subject).toBe('Would you recommend Bloom? (Bloom)');
    expect(contactTimeline(ctx, ann.id).items.filter((x) => x.type === 'survey.sent')).toHaveLength(
      2,
    );
  });

  it('respects the do-not-send list and reports problems', async () => {
    const { ctx, ann } = setup();
    expect(
      await code(
        sendSurvey(ctx, mailbox(), { contactId: ann.id, survey: 'csat', ticketId: 'nope' }),
      ),
    ).toBe('NOT_FOUND');
    const failed = mailbox(true);
    expect(
      await code(
        sendSurvey(ctx, failed, { contactId: ann.id, survey: 'csat', idempotencyKey: 'k' }),
      ),
    ).toBe('CONFLICT');
    // A failed send can be tried again with the same key.
    expect(
      (await sendSurvey(ctx, mailbox(), { contactId: ann.id, survey: 'csat', idempotencyKey: 'k' }))
        .status,
    ).toBe('sent');
    suppress(ctx, 'email', 'ann@mail.example', 'complaint');
    expect((await sendSurvey(ctx, mailbox(), { contactId: ann.id, survey: 'csat' })).status).toBe(
      'suppressed',
    );
    const noBase = setup(null);
    expect(
      await code(sendSurvey(noBase.ctx, mailbox(), { contactId: noBase.ann.id, survey: 'nps' })),
    ).toBe('VALIDATION');
  });
});

describe('answers', () => {
  function token(
    ctx: TestCtx,
    contactId: string,
    survey: 'csat' | 'nps',
    messageId: string,
    ticketId?: string,
  ) {
    return signTrackingToken(ctx, {
      kind: 'survey',
      contactId,
      messageId,
      survey,
      ...(ticketId === undefined ? {} : { ticketId }),
    });
  }

  it('saves an answer once, and lets people change it or add a comment', () => {
    const { ctx, ann } = setup();
    const t = createTicket(ctx, { subject: 'Help', contactId: ann.id });
    const tok = token(ctx, ann.id, 'csat', 'm1', t.id);
    const first = recordSurveyAnswer(ctx, tok, { score: 4 });
    expect(first).toMatchObject({ survey: 'csat', score: 4, ticketId: t.id, comment: null });
    const again = recordSurveyAnswer(ctx, tok, { score: 5, comment: ' Lovely! ' });
    expect(again).toMatchObject({ id: first.id, score: 5, comment: 'Lovely!' });
    expect(recordSurveyAnswer(ctx, tok, { score: 5, comment: '' }).comment).toBe('Lovely!');
    const events = contactTimeline(ctx, ann.id).items.filter((e) => e.type === 'survey.answered');
    expect(events).toHaveLength(1);
    expect(events[0]?.properties).toMatchObject({ score: 4, ticketId: t.id });
    // Survey links are never counted as opens, clicks or unsubscribes.
    expect(recordTrackingHit(ctx, tok)).toBeNull();
  });

  it('refuses bad links and scores, and copes with deleted records', async () => {
    const { ctx, ann } = setup();
    const tok = token(ctx, ann.id, 'csat', 'm1');
    expect(await code(() => recordSurveyAnswer(ctx, tok, { score: 6 }))).toBe('VALIDATION');
    expect(await code(() => recordSurveyAnswer(ctx, tok, { score: 2.5 }))).toBe('VALIDATION');
    expect(await code(() => recordSurveyAnswer(ctx, 'abc.def', { score: 3 }))).toBe('VALIDATION');
    const open = signTrackingToken(ctx, { kind: 'open', contactId: ann.id, messageId: 'm' });
    expect(surveyLink(ctx, open)).toBeNull();
    const gone = token(ctx, 'deleted-contact', 'nps', 'm2', 'deleted-ticket');
    expect(
      recordSurveyAnswer(ctx, gone, { score: 0, at: new Date('2026-12-02T00:00:00Z') }),
    ).toMatchObject({
      contactId: null,
      ticketId: null,
      createdAt: '2026-12-02T00:00:00.000Z',
    });
  });

  it('adds up NPS and satisfaction', () => {
    const { ctx, ann } = setup();
    expect(surveyResults(ctx, 'nps')).toMatchObject({ responses: 0, nps: null, average: null });
    expect(surveyResults(ctx, 'csat')).toMatchObject({ responses: 0, satisfied: null });
    [10, 9, 8, 7, 3].forEach((score, i) => {
      recordSurveyAnswer(ctx, token(ctx, ann.id, 'nps', `n${String(i)}`), { score });
    });
    [5, 4, 2].forEach((score, i) => {
      recordSurveyAnswer(ctx, token(ctx, ann.id, 'csat', `c${String(i)}`), { score });
    });
    expect(surveyResults(ctx, 'nps')).toMatchObject({
      responses: 5,
      promoters: 2,
      passives: 2,
      detractors: 1,
      nps: 20,
      average: 7.4,
    });
    const csat = surveyResults(ctx, 'csat');
    expect(csat).toMatchObject({ responses: 3, satisfied: 66.7, average: 3.67 });
    expect(csat.byScore).toEqual({ '1': 0, '2': 1, '3': 0, '4': 1, '5': 1 });
    expect(surveyResults(ctx, 'nps', { since: new Date('2027-01-01T00:00:00Z') }).responses).toBe(
      0,
    );
  });

  it('builds a safe answer page', () => {
    const html = surveyFormHtml('nps', 8, 'Bloom <Florist>');
    expect(html).toContain('value="8" required checked');
    expect(html).toContain('Bloom &lt;Florist&gt;');
    expect(html.match(/type="radio"/g)).toHaveLength(11);
    expect(surveyFormHtml('csat', null, 'B')).not.toContain('checked');
  });
});

describe('the "Send a survey" workflow step', () => {
  it('sends one survey per step', async () => {
    const { ctx, ann } = setup();
    const box = mailbox();
    const reg = registerEmailActions(builtInActions(), box);
    const wf = createWorkflow(ctx, reg, {
      name: 'After help',
      definition: {
        trigger: { type: 'manual' },
        entry: 's',
        nodes: [
          {
            id: 's',
            type: 'action',
            action: 'send_survey',
            params: { survey: 'csat', question: 'Did we help?' },
            next: 't',
          },
          { id: 't', type: 'action', action: 'send_survey', params: { survey: 'nps' }, next: null },
        ],
      },
    });
    setWorkflowStatus(ctx, reg, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    await drain(ctx, reg);
    expect(box.sent.map((e) => e.subject)).toEqual([
      'Did we help? (Bloom)',
      'How likely are you to recommend us to a friend? (Bloom)',
    ]);
  });
});
