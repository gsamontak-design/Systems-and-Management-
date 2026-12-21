import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  registerEmailActions,
  subscribe,
  tick,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import { owner, teammate } from './kit.js';

function mailbox() {
  const sent: OutgoingEmail[] = [];
  const email: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p' });
    },
  };
  return { sent, email, registry: registerEmailActions(builtInActions(), email) };
}
const template = (extra = {}) => ({
  template: { name: 'Spring', subject: 'Spring', body: 'Hi', kind: 'marketing', ...extra },
});
const emailField = {
  key: 'email',
  label: 'Email',
  type: 'email',
  required: true,
  saveTo: 'email',
};

describe('app API: marketing extras', () => {
  it('the email preview says who sees a block', async () => {
    const { ok } = await owner();
    const list = await ok<{ id: string }>('createHandPickedList', { name: 'VIP' });
    const { html } = await ok<{ html: string }>('renderEmail', {
      body: `Hi\n\n%? on=${list.id}\nSecret`,
    });
    expect(html).toContain('Only for people on “VIP”');
  });

  it('a form becomes a pop-up, and stops being one', async () => {
    const { ok, call } = await owner();
    const popup = { title: 'Wait', when: 'leaving', amount: 0, againAfterDays: 7 };
    await ok('createForm', { form: { id: 'join', name: 'Join', fields: [emailField], popup } });
    expect(await ok('form', { id: 'join' })).toMatchObject({ form: { popup }, popupCode: null });
    expect(await ok('updateForm', { id: 'join', patch: { popup: null } })).toMatchObject({
      popup: null,
    });
    expect(await ok('archiveForm', { id: 'join', archived: true })).toMatchObject({ popup: null });
    expect((await call('updateForm', { id: 'nope', patch: {} })).status).toBe(404);
  });

  it('tests two versions of a page and keeps one', async () => {
    const { ok, call } = await owner();
    const page = await ok<{ id: string }>('createLandingPage', {
      page: { title: 'A', blocks: [{ type: 'heading', text: 'A' }] },
    });
    const version = { title: 'B', blocks: [{ type: 'heading', text: 'B' }] };
    expect(await ok('startPageTest', { id: page.id, version })).toMatchObject({
      live: false,
      test: { verdict: 'too_little' },
    });
    expect(await ok('landingPage', { id: page.id })).toMatchObject({
      tests: [{ title: 'B', html: '<h1>B</h1>' }],
    });
    expect((await call('endPageTest', { id: page.id, keep: 'c' })).status).toBe(400);
    expect(await ok('endPageTest', { id: page.id, keep: 'b' })).toMatchObject({
      page: { title: 'B' },
    });
  });

  it('nothing goes out before an admin says yes', async () => {
    const { sent, email, registry } = mailbox();
    const { ok, call, ids, ctx, base } = await owner({ channels: { email }, registry });
    subscribe(ctx, ids.ann ?? '', { channel: 'email', basis: 'consent', source: 'form' });
    const staff = await teammate(ctx, base, 'staff');
    const viewer = await teammate(ctx, base, 'viewer');
    const t = await ok<{ id: string; updatedAt: string }>('createTemplate', template());
    const what = { kind: 'email', id: t.id };
    expect(await staff('setMarketingApproval', { on: true })).toBe(403);
    expect(await ok('setMarketingApproval', { on: true })).toEqual({ on: true });

    const list = await ok<{ id: string }>('createHandPickedList', { name: 'All' });
    await ok('addToList', { id: list.id, contactIds: [ids.ann] });
    const campaign = { templateId: t.id, segmentId: list.id, subjectB: 'Tulips', testPercent: 100 };
    for (const [op, args] of [
      ['sendEmail', { templateId: t.id, contactId: ids.ann }],
      ['sendCampaign', campaign],
    ] as const) {
      const res = await call(op, args);
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain("needs an admin's approval");
    }
    expect(await viewer('requestContentApproval', what)).toBe(403);
    expect(await staff('requestContentApproval', what)).toBe(200);
    expect(await ok('marketingApprovals')).toMatchObject({ on: true, items: [{ name: 'Spring' }] });
    const decision = { ...what, decision: 'approved', updatedAt: t.updatedAt };
    expect(await staff('decideContentApproval', decision)).toBe(403);
    expect((await call('decideContentApproval', { ...decision, updatedAt: 'x' })).status).toBe(409);
    await ok('decideContentApproval', decision);
    expect(await ok('contentApproval', what)).toMatchObject({ on: true, status: 'approved' });
    // Another subject line is new content: only an admin can bring one in.
    expect(await staff('sendCampaign', campaign)).toBe(403);
    expect(await ok('sendCampaign', campaign)).toMatchObject({ enrolled: 1 });
    await tick(ctx, registry);
    expect(sent).toHaveLength(1);
    expect((await call('contentApproval', { ...what, kind: 'x' })).status).toBe(400);

    const page = await ok<{ id: string }>('createLandingPage', {
      page: { title: 'P', blocks: [{ type: 'divider' }] },
    });
    const publish = { id: page.id, published: true };
    expect((await call('publishLandingPage', publish)).status).toBe(409);
    await ok('decideContentApproval', { kind: 'page', id: page.id, decision: 'approved' });
    expect((await call('publishLandingPage', publish)).status).toBe(200);
  });

  it('events: guests, places, attendance', async () => {
    const { ok, call, ids, ctx, base } = await owner();
    const startsAt = new Date(ctx.now().getTime() + 86_400_000).toISOString();
    const g = await ok<{ id: string }>('createGathering', {
      gathering: { name: 'Open day', startsAt, places: 1 },
    });
    const guest = { id: g.id, contactId: ids.ann };
    expect(await ok('inviteGuests', { id: g.id, contactIds: [ids.ann] })).toEqual({ invited: 1 });
    expect(await ok('signUpGuest', guest)).toEqual({ status: 'coming' });
    await ok('markGuest', { ...guest, status: 'came' });
    expect((await call('markGuest', { ...guest, status: 'x' })).status).toBe(400);
    expect(await ok('gathering', { id: g.id })).toMatchObject({
      gathering: { counts: { came: 1 } },
      guests: [{ contactId: ids.ann, status: 'came' }],
    });
    await ok('removeGuest', guest);
    expect(await ok('updateGathering', { id: g.id, patch: { places: 5 } })).toMatchObject({
      places: 5,
    });
    expect(await ok('cancelGathering', { id: g.id })).toMatchObject({ name: 'Open day' });
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('gatherings')).toBe(200);
    expect(await viewer('deleteGathering', { id: g.id })).toBe(403);
    await ok('deleteGathering', { id: g.id });
    expect(await ok('gatherings')).toEqual([]);
  });

  it('similar people, saved as a list', async () => {
    const { ok, call, ids } = await owner();
    const list = await ok<{ id: string }>('createHandPickedList', { name: 'Best' });
    expect((await call('similarPeople', { listId: list.id })).status).toBe(400);
    await ok('addToList', { id: list.id, contactIds: [ids.ann] });
    expect(await ok('similarPeople', { listId: list.id })).toMatchObject({ basedOn: 1 });
    await ok('saveSimilarList', { name: 'Alike', contactIds: [ids.ann] });
    expect(await ok('segments')).toContainEqual(
      expect.objectContaining({ name: 'Alike', size: 1 }),
    );
  });
});
