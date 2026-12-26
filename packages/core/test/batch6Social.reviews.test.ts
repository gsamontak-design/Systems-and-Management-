import { beforeEach, describe, expect, it } from 'vitest';
import { draftReviewAnswer } from '../src/ai/helpers.js';
import type { AiMessage, ChatModel } from '../src/ai/model.js';
import { receiveEmail } from '../src/channels/replies.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { eraseContact, erasureConfirmation } from '../src/crm/privacy.js';
import {
  approveReviewAnswer,
  deleteReview,
  getReview,
  listReviews,
  markReviewAnswered,
  saveReview,
  setKeepReviewEmails,
  type ReviewInput,
} from '../src/service/reviewAnswers.js';
import { actorFor, createFirstOwner, type User } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let sam: User;
beforeEach(() => {
  ctx = makeCtx();
  sam = createFirstOwner(ctx, {
    ...{ email: 'sam@bloom.example', name: 'Sam', password: 'correct horse battery' },
  });
  ctx.actor = actorFor(sam);
});

const REVIEW: ReviewInput = {
  ...{ site: 'google', author: 'Kim Lee', stars: 2, body: 'The roses came late.' },
  ...{ reviewedOn: '2026-12-01', url: null },
};
const mail = (from: string, subject: string, text = 'See it online') => ({
  ...{ messageId: `<${subject}@mail>`, from, subject, replyTo: [], text, headers: {} },
});

describe('answering reviews', () => {
  it('goes from review to approved answer to answered, by a person', () => {
    const { id } = saveReview(ctx, REVIEW);
    expect(() => markReviewAnswered(ctx, id)).toThrow('Approve the answer first');
    expect(() => approveReviewAnswer(ctx, sam, id, ' ')).toThrow('write an answer first');
    const ai = { ...ctx, actor: { kind: 'assistant' as const, id: null, name: 'SAM' } };
    expect(() => approveReviewAnswer(ai, sam, id, 'Sorry!')).toThrow('A person has to approve');
    expect(approveReviewAnswer(ctx, sam, id, 'Sorry, Kim!')).toMatchObject({
      status: 'approved',
      approvedByName: 'Sam',
    });
    expect(saveReview(ctx, { ...REVIEW, stars: 3 }, id).status).toBe('approved');
    expect(saveReview(ctx, { ...REVIEW, body: 'All fine now.' }, id).status).toBe('new');
    approveReviewAnswer(ctx, sam, id, 'Thank you, Kim!');
    expect(markReviewAnswered(ctx, id).status).toBe('answered');
    const waiting = saveReview(ctx, { ...REVIEW, reviewedOn: '2026-01-01', stars: null });
    expect(listReviews(ctx).map((r) => r.id)).toEqual([waiting.id, id]);
    deleteReview(ctx, id);
    expect(() => getReview(ctx, id)).toThrow('not found');
    expect(() => {
      deleteReview(ctx, id);
    }).toThrow('not found');
    expect(() => saveReview(ctx, { ...REVIEW, reviewedOn: '2027-01-01' })).toThrow('still to come');
  });

  it('drafts with the review only, never with what SAM knows about them', async () => {
    createContact(ctx, { firstName: 'Kim', lastName: 'Lee', email: 'kim@example.com' });
    const { id } = saveReview(ctx, REVIEW);
    let asked: AiMessage[] = [];
    const model: ChatModel = {
      name: 'fake',
      chat: (messages) => {
        asked = messages;
        return Promise.resolve({
          content: 'Thank you, and sorry the roses were late.',
          toolCalls: [],
        });
      },
    };
    const draft = await draftReviewAnswer(ctx, model, id);
    expect(draft.text).toContain('sorry');
    expect(JSON.stringify(asked)).toContain('The roses came late.');
    expect(JSON.stringify(asked)).not.toContain('kim@example.com');
    expect(getReview(ctx, id).answer).toBeNull();
  });

  it('keeps emails from review sites once this is switched on, for a person to check', () => {
    const note = mail('noreply@google.com', 'Kim left a review', 'Kim gave 4 stars');
    receiveEmail(ctx, note);
    expect(listReviews(ctx)).toEqual([]);
    setKeepReviewEmails(ctx, true);
    receiveEmail(ctx, note);
    receiveEmail(ctx, note);
    receiveEmail(ctx, mail('noreply@google.com', 'Review your settings'));
    receiveEmail(ctx, mail('noreply@google.com', 'Your bill', '5 stars'));
    receiveEmail(ctx, mail('a@notgoogle.com', 'New review', '5 stars'));
    receiveEmail(ctx, mail('a@mail.trustpilot.com', 'New review for you'));
    const kept = listReviews(ctx);
    expect(kept.map((r) => [r.site, r.stars, r.fromEmail]).sort()).toEqual([
      ['google', 4, true],
      ['trustpilot', null, true],
    ]);
    const google = kept.find((r) => r.site === 'google');
    expect(google?.body).toBe('Kim left a review\n\nKim gave 4 stars');
    expect(saveReview(ctx, REVIEW, google?.id).fromEmail).toBe(false);
    setKeepReviewEmails(ctx, false);
    receiveEmail(ctx, mail('noreply@google.com', 'Another new review'));
    expect(listReviews(ctx)).toHaveLength(2);
  });

  it('forgets the name of someone who was erased', () => {
    const kim = createContact(ctx, {
      firstName: 'Kim',
      lastName: 'Lee',
      email: 'k@example.com',
    }).id;
    const { id } = saveReview(ctx, REVIEW);
    eraseContact(ctx, kim, erasureConfirmation(getContact(ctx, kim)));
    expect(getReview(ctx, id).author).toBe('Someone');
  });
});
