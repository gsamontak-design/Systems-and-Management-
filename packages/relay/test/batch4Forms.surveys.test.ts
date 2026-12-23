import { describe, expect, it } from 'vitest';
import {
  cleanSurveyAnswer,
  contactTimeline,
  createContact,
  deleteOwnSurvey,
  eraseContact,
  exportContactData,
  listOwnSurveys,
  mergeContacts,
  ownSurveyLink,
  ownSurveyResults,
  publishFormStates,
  publishOwnSurveys,
  pullRelay,
  saveOwnSurvey,
  saveSettings,
  sendOwnSurvey,
} from '@sam/core';
import { mailbox } from '../../core/test/batch4Forms.stripe.js';
import { connected } from './batch4Forms.helpers.js';

const QUESTIONS = [
  { type: 'stars' as const, label: 'How was the class?', required: true },
  { type: 'choices' as const, label: 'What did you like?', options: ['Flowers', 'Tea', 'Tea'] },
  { type: 'yesno' as const, label: 'Would you come again?' },
  { type: 'text' as const, label: 'Anything <else>?' },
];

async function ready() {
  const c = await connected();
  saveSettings(c.ctx, { publicBaseUrl: c.base });
  const survey = saveOwnSurvey(c.ctx, { name: 'After the class', questions: QUESTIONS });
  await publishFormStates(c.ctx, c.fetchImpl);
  await publishOwnSurveys(c.ctx, c.fetchImpl);
  return { ...c, survey, post: mailbox() };
}
const linkIn = (text: string | undefined) => /\/ask\/\S+/.exec(text ?? '')?.[0] ?? '';

describe('surveys with your own questions', () => {
  it('waits for a relay that has the page', async () => {
    const { ctx, base, fetchImpl } = await connected();
    saveSettings(ctx, { publicBaseUrl: base });
    const survey = saveOwnSurvey(ctx, { name: 'S', questions: QUESTIONS });
    const ann = createContact(ctx, { email: 'ann@m.example' });
    const post = mailbox();
    await expect(sendOwnSurvey(ctx, post, survey.id, ann.id)).rejects.toThrow(/relay/i);
    expect(ownSurveyResults(ctx, survey.id).link).toBeNull();
    let called = 0;
    await publishOwnSurveys(ctx, (...a: Parameters<typeof fetch>) => {
      called++;
      return fetchImpl(...a);
    });
    expect([called, post.sent.length]).toEqual([0, 0]);
  });

  it('keeps a person’s answers with their name, and the last ones when sent twice', async () => {
    const { ctx, fetchImpl, get, send, survey, post } = await ready();
    const ann = createContact(ctx, { email: 'ann@m.example', firstName: 'Ann' });
    await sendOwnSurvey(ctx, post, survey.id, ann.id);
    const link = linkIn(post.sent.at(-1)?.text);
    const page = await get(link);
    expect(page.text).toContain('How was the class? *');
    expect(page.text).toContain('Anything &lt;else&gt;?');
    // Opening the page (as mail scanners do) saves nothing.
    await pullRelay(ctx, fetchImpl);
    expect(ownSurveyResults(ctx, survey.id).people).toBe(0);

    const missing = await send(link, { q4: 'Lovely "tea"' });
    expect(missing.status).toBe(400);
    expect(missing.text).toContain('Please answer “How was the class?”');
    expect(missing.text).toContain('Lovely &quot;tea&quot;');

    await send(link, { q1: '3', q3: 'yes' });
    expect((await send(link, { q1: '5', 'q2[]': 'Tea', q3: 'yes', q4: 'Lovely' })).text).toContain(
      'Thank you',
    );
    await pullRelay(ctx, fetchImpl);
    const r = ownSurveyResults(ctx, survey.id);
    expect(r.people).toBe(1);
    expect(r.questions[0]).toMatchObject({ answered: 1, average: 5 });
    expect(r.questions[1]?.counts).toEqual([
      { answer: 'Flowers', n: 0 },
      { answer: 'Tea', n: 1 },
    ]);
    expect(r.questions[3]?.texts).toMatchObject([{ text: 'Lovely', name: 'Ann' }]);
    const seen = contactTimeline(ctx, ann.id).items.map((e) => e.type);
    expect(seen.filter((t) => t === 'own_survey.answered')).toHaveLength(1);
    expect(seen).toContain('own_survey.sent');
  });

  it('takes answers without a name from the open link, and refuses a changed link', async () => {
    const { ctx, base, fetchImpl, get, send, survey, post } = await ready();
    const path = `/ask/${survey.id}`;
    expect(ownSurveyLink(ctx, survey.id)).toBe(`${base}${path}`);
    await send(path, { q1: '4' });
    await send(path, { q1: '2', q3: 'no' });
    await pullRelay(ctx, fetchImpl);
    const r = ownSurveyResults(ctx, survey.id);
    expect([r.people, r.questions[0]?.average]).toEqual([2, 3]);
    const ann = createContact(ctx, { email: 'ann@m.example' });
    await sendOwnSurvey(ctx, post, survey.id, ann.id);
    const link = linkIn(post.sent.at(-1)?.text);
    expect((await get(`${link}x`)).status).toBe(404);
    expect((await send(`${link}x`, { q1: '1' })).status).toBe(404);
    expect((await get('/ask/none')).status).toBe(404);
  });

  it('closes, opens and deletes a survey, and keeps answers with their question', async () => {
    const { ctx, fetchImpl, get, send, survey, post } = await ready();
    const path = `/ask/${survey.id}`;
    await send(path, { q1: '4', q3: 'yes' });
    await pullRelay(ctx, fetchImpl);
    const kept = survey.questions.filter((q) => q.id !== 'q1');
    const changed = saveOwnSurvey(
      ctx,
      {
        name: 'Changed',
        questions: [...kept, { type: 'score', label: 'New' }],
        active: false,
      },
      survey.id,
    );
    // The number of the question that went is not used again.
    expect(changed.questions.map((q) => q.id)).toEqual(['q2', 'q3', 'q4', 'q5']);
    expect(ownSurveyResults(ctx, survey.id).questions[1]?.answered).toBe(1);
    await publishOwnSurveys(ctx, fetchImpl);
    expect((await get(path)).status).toBe(404);
    const ann = createContact(ctx, { email: 'ann@m.example' });
    await expect(sendOwnSurvey(ctx, post, survey.id, ann.id)).rejects.toThrow(/closed/);
    deleteOwnSurvey(ctx, survey.id);
    expect(listOwnSurveys(ctx)).toEqual([]);
    expect(() => ownSurveyResults(ctx, survey.id)).toThrow();
  });

  it('follows a person when merged, exported and erased', async () => {
    const { ctx, fetchImpl, send, survey, post } = await ready();
    const ann = createContact(ctx, { email: 'ann@m.example' });
    const twin = createContact(ctx, { email: 'ann2@m.example' });
    await sendOwnSurvey(ctx, post, survey.id, twin.id);
    const link = linkIn(post.sent.at(-1)?.text);
    await send(link, { q1: '4' });
    await pullRelay(ctx, fetchImpl);
    mergeContacts(ctx, ann.id, twin.id);
    expect(JSON.stringify(exportContactData(ctx, ann.id))).toContain('"ownSurveyAnswers":[{');
    eraseContact(ctx, ann.id, 'ann@m.example');
    expect(ownSurveyResults(ctx, survey.id).people).toBe(0);
    // An old link does not bring an erased person back.
    await send(link, { q1: '1' });
    await pullRelay(ctx, fetchImpl);
    expect(ownSurveyResults(ctx, survey.id).people).toBe(0);
  });

  it('refuses surveys that make no sense, on both sides', async () => {
    const { ctx, put } = await connected();
    const q = { type: 'choice' as const, label: 'Pick', options: ['One', 'one'] };
    expect(() => saveOwnSurvey(ctx, { name: 'S', questions: [q] })).toThrow(/two different/);
    expect(() => saveOwnSurvey(ctx, { name: 'S', questions: [] })).toThrow();
    const good = { id: 'q1', type: 'text', label: 'L', options: [], required: false };
    const s = { id: 's1', name: 'S', intro: null, thankYou: 'T', questions: [good] };
    expect((await put('/surveys', { surveys: [s] })).status).toBe(200);
    for (const bad of [
      null,
      { surveys: 'x' },
      { surveys: [{ ...s, id: 'a b' }] },
      { surveys: [{ ...s, thankYou: '' }] },
      { surveys: [{ ...s, questions: [] }] },
      { surveys: [{ ...s, questions: [{ ...good, type: 'file' }] }] },
    ]) {
      expect((await put('/surveys', bad)).status).toBe(400);
    }
  });

  it('checks each kind of answer', () => {
    const of = (type: Parameters<typeof cleanSurveyAnswer>[0]['type'], typed: string) =>
      cleanSurveyAnswer(
        { id: 'q1', type, label: 'L', options: ['A', 'B'], required: false },
        typed,
      );
    expect([of('stars', '5'), of('stars', '6'), of('stars', ' ')]).toEqual([5, null, null]);
    expect([of('score', '10'), of('score', '0'), of('score', '11')]).toEqual([10, 0, null]);
    expect([of('yesno', 'yes'), of('yesno', 'maybe')]).toEqual(['yes', null]);
    expect([of('choice', 'A'), of('choice', 'C')]).toEqual(['A', null]);
    expect([of('choices', 'B\nC\nA'), of('choices', 'C')]).toEqual([['A', 'B'], null]);
    expect(of('text', 'x'.repeat(3000))).toHaveLength(2000);
  });
});
