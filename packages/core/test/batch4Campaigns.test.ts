import { describe, expect, it } from 'vitest';
import {
  campaignAdvice,
  createCampaign,
  createForm,
  createPlannedCampaign,
  createProduct,
  explainCampaign,
  listCampaigns,
  listLandingPages,
  listTemplates,
  planCampaign,
  recordEvent,
  setAiStopped,
  type AiMessage,
  type ChatModel,
  type Ctx,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx } from './helpers.js';

function fake(...answers: unknown[]) {
  const seen: { messages: AiMessage[]; options: unknown }[] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages, options) => {
      seen.push({ messages: [...messages], options });
      const a = answers[Math.min(seen.length, answers.length) - 1];
      return Promise.resolve({ content: typeof a === 'string' ? a : JSON.stringify(a) } as never);
    },
  };
  return { model, seen };
}

const plan = (body: string) => ({
  name: 'Spring lawns',
  emails: [
    { subject: 'Your lawn\nin spring', body, day: 0 },
    { subject: '', body: 'x', day: 2 },
  ],
  page: { title: 'Lawns', description: 'Fresh lawns', text: 'We mow.', points: ['Tidy', ''] },
  posts: [
    { channel: 'facebook', text: 'Spring is here', day: 400 },
    { channel: 'myspace', text: 'Hello', day: 1 },
  ],
});
const posts = (ctx: Ctx) =>
  ctx.db.prepare('SELECT channel, status, planned_for FROM social_posts ORDER BY text').all();

describe('295: a campaign from a goal', () => {
  it('writes drafts, fixes invented prices once, and saves nothing by itself', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    createProduct(ctx, { name: 'Mowing', unitPrice: 40, currency: 'GBP' });
    const { model, seen } = fake(
      plan('Hi {{firstName|there}}, only £15!'),
      plan('Hi {{firstName|there}}, from £40.'),
    );
    const p = await planCampaign(ctx, model, {
      goal: 'More lawn customers, card 4111 1111 1111 1111',
      emails: 2,
      posts: 2,
    });
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain('4111 1111');
    expect(seen[0]?.options).toMatchObject({ maxTokens: 4000 });
    expect(p.warnings).toEqual([]);
    expect(p.emails).toEqual([
      { subject: 'Your lawn in spring', body: 'Hi {{firstName|there}}, from £40.', day: 0 },
    ]);
    expect(p.page?.points).toEqual(['Tidy']);
    expect(p.posts).toEqual([
      { channel: 'facebook', text: 'Spring is here', day: 90 },
      { channel: 'facebook', text: 'Hello', day: 1 },
    ]);
    expect([listCampaigns(ctx), listTemplates(ctx), listLandingPages(ctx), posts(ctx)]).toEqual([
      [],
      [],
      [],
      [],
    ]);

    // Still wrong the second time: it comes back with a warning.
    const again = await planCampaign(ctx, fake(plan('Call £15')).model, { goal: 'More customers' });
    expect(again.warnings[0]).toContain('£15');
    await expect(planCampaign(ctx, fake('no').model, { goal: 'More customers' })).rejects.toThrow(
      'unclear answer',
    );
    setAiStopped(ctx, true);
    await expect(planCampaign(ctx, model, { goal: 'More customers' })).rejects.toThrow();
  });

  it('makes only what was kept, as drafts, and all or nothing', () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const form = createForm(ctx, {
      id: 'ask',
      name: 'Ask',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
    const kept = {
      name: 'Spring lawns',
      startsOn: '2027-03-01',
      emails: [{ subject: 'Hello', body: 'Hi {{firstName|there}}', day: 0 }],
      page: { title: 'Lawns', description: '', text: 'We mow.', points: ['Tidy'], formId: form.id },
      posts: [{ channel: 'facebook' as const, text: 'Spring', day: 3 }],
    };
    expect(() =>
      createPlannedCampaign(ctx, {
        ...kept,
        posts: [{ channel: 'facebook', text: '  ', day: 0 }],
      }),
    ).toThrow();
    expect([listCampaigns(ctx), listTemplates(ctx), listLandingPages(ctx)]).toEqual([[], [], []]);
    expect(() =>
      createPlannedCampaign(ctx, { ...kept, emails: [], page: null, posts: [] }),
    ).toThrow('Keep at least one');

    const c = createPlannedCampaign(ctx, kept);
    expect(c).toMatchObject({ startsOn: '2027-03-01', endsOn: '2027-03-04' });
    expect(c.notes).toContain('meant for 2027-03-01');
    expect(listTemplates(ctx)[0]).toMatchObject({
      name: 'Spring lawns: email 1',
      kind: 'marketing',
    });
    expect(listLandingPages(ctx)[0]).toMatchObject({ title: 'Lawns', published: false });
    expect(posts(ctx)).toMatchObject([{ channel: 'facebook', status: 'planned' }]);
    // Nothing left the computer, or waits to.
    expect(ctx.db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
    expect(() => createPlannedCampaign(ctx, kept)).toThrow();
    const small = createPlannedCampaign(ctx, {
      ...kept,
      name: 'Only a post',
      emails: [],
      page: null,
    });
    expect(small.notes).toContain('1 social post on the calendar');
  });
});

/** Visits and sign-ups of a campaign, as its links bring them. */
function traffic(ctx: Ctx, tag: string, visits: number, signUps: number) {
  ctx.db
    .prepare(
      "INSERT INTO tracking_links (id, name, url, source, medium, campaign, created_at) VALUES (?, ?, 'https://x.example', 'a', 'b', ?, ?)",
    )
    .run(ctx.newId(), tag, tag, ctx.now().toISOString());
  if (visits > 0)
    ctx.db
      .prepare(
        "INSERT INTO landing_page_views (slug, day, campaign, views) VALUES ('p', '2026-12-01', ?, ?)",
      )
      .run(tag, visits);
  for (let i = 0; i < signUps; i++) {
    recordEvent(ctx, {
      type: 'form.submitted',
      anonymousId: `${tag}${String(i)}`,
      source: 'system',
      properties: { utm: { campaign: tag } },
    });
  }
}

describe('296: what the results mean', () => {
  it('works out facts and next steps itself, and says when it is too early', () => {
    const ctx = makeCtx();
    const empty = createCampaign(ctx, { name: 'Empty' });
    expect(campaignAdvice(ctx, empty.id)).toMatchObject({
      facts: [],
      steps: [expect.stringContaining('tracking link')],
    });

    const first = createCampaign(ctx, { name: 'First', costCents: 5000 });
    traffic(ctx, first.tag, 200, 20);
    const a = campaignAdvice(ctx, first.id);
    expect(a.facts.map((f) => f.text)).toContain(
      '200 visits; visits that became a sign-up: 20 (10%).',
    );
    expect(a.tooEarly.join(' ')).toContain('no earlier campaign with enough visits');

    const few = createCampaign(ctx, { name: 'Few' });
    traffic(ctx, few.tag, 12, 6);
    const f = campaignAdvice(ctx, few.id);
    expect(f.tooEarly.join(' ')).toContain('12 visits is too few');
    expect(f.facts.map((x) => x.text).join(' ')).not.toContain('%');
    expect(f.steps.join(' ')).toContain('Fill in what the campaign cost');

    const weak = createCampaign(ctx, { name: 'Weak' });
    traffic(ctx, weak.tag, 200, 4);
    const w = campaignAdvice(ctx, weak.id);
    expect(w.facts.map((x) => x.text).join(' ')).toContain('In your other campaign');
    expect(w.steps[0]).toContain('Fewer visitors signed up than usual for you');
    expect(campaignAdvice(ctx, first.id).steps[0]).toContain('better than usual');
    const quiet = createCampaign(ctx, { name: 'Quiet' });
    traffic(ctx, quiet.tag, 0, 0);
    expect(campaignAdvice(ctx, quiet.id).steps).toContain(
      'Share the campaign’s links, or send its first email.',
    );
  });

  it('keeps only sentences of the AI that match the facts they name', async () => {
    const ctx = makeCtx();
    const c = createCampaign(ctx, { name: 'First', costCents: 5000 });
    traffic(ctx, c.tag, 200, 20);
    const s = (text: string, ...facts: string[]) => ({ text, facts });
    const good = s('Of 200 visits, 20 became a sign-up.', 'F2');
    const { model } = fake({
      sentences: [
        good,
        s('Of 300 visits, 20 became a sign-up.', 'F2'),
        s('It had 200 visits.', 'F1'), // Not in the fact it names.
        s('It went well.', 'F99'),
        s('Half of them signed up.', 'F2'),
        s('They signed up because of the price.', 'F2'),
      ],
    });
    const r = await explainCampaign(ctx, model, c.id);
    expect(r.sentences).toEqual([
      { text: good.text, facts: ['200 visits; visits that became a sign-up: 20 (10%).'] },
    ]);
    await expect(
      explainCampaign(ctx, fake({ sentences: [s('It made 9 deals.', 'F1')] }).model, c.id),
    ).rejects.toThrow('left them out');
    await expect(explainCampaign(ctx, fake('?').model, c.id)).rejects.toThrow('unclear');
    const empty = createCampaign(ctx, { name: 'Empty' });
    expect((await explainCampaign(ctx, fake('?').model, empty.id)).sentences).toEqual([]);
  });
});
