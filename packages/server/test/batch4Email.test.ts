import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  createDeal,
  createHandPickedList,
  addToList,
  createUser,
  defineCustomField,
  ensureDefaultPipeline,
  recordEvent,
  registerEmailActions,
  saveRole,
  saveSettings,
  subscribe,
  tick,
  updateUser,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import { owner, teammate, type Answer } from './kit.js';

const PASSWORD = 'correct horse battery';
const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 Market St',
};

async function setup() {
  const sent: OutgoingEmail[] = [];
  const email: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
    },
  };
  const registry = registerEmailActions(builtInActions(), email);
  const o = await owner({ channels: { email }, registry });
  const template = (body: string, more: Record<string, unknown> = {}) =>
    o.ok<{ id: string }>('createTemplate', {
      template: {
        name: `T ${body.slice(0, 40)}`,
        subject: 'S',
        body,
        kind: 'transactional',
        ...more,
      },
    });
  return { ...o, sent, registry, template };
}

/** Someone who signs in for real, so what they may see is worked out as in the app. */
async function signIn(base: string, email: string) {
  let cookie = '';
  const call = async (op: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, body: (await res.json()) as Answer['body'] };
  };
  await call('login', { email, password: PASSWORD });
  return call;
}

describe('blocks, folders and details', () => {
  it('keeps blocks and folders, for people who may change things', async () => {
    const { ok, ctx, base, template } = await setup();
    const block = await ok<{ id: string }>('createSavedBlock', {
      block: { name: 'Offer', body: 'Ten off' },
    });
    const t = await template(`:: saved ${block.id}`);
    expect(
      (await ok<{ html: string }>('renderEmail', { body: `:: saved ${block.id}` })).html,
    ).toContain('Ten off');
    await ok('updateSavedBlock', { id: block.id, block: { name: 'Offer', body: 'Half' } });
    expect(await ok('savedBlocks')).toMatchObject([{ body: 'Half', usedBy: [{ id: t.id }] }]);

    const folder = await ok<{ id: string }>('createFolder', { name: 'Spring' });
    await ok('moveToFolder', { kind: 'email', id: t.id, folderId: folder.id });
    expect(await ok('folders', { kind: 'email' })).toMatchObject({ placed: { [t.id]: folder.id } });
    await ok('renameFolder', { id: folder.id, name: 'Summer' });
    await ok('moveToFolder', { kind: 'email', id: t.id, folderId: null });
    await ok('deleteFolder', { id: folder.id });
    await ok('deleteTemplate', { id: t.id });
    await ok('deleteSavedBlock', { id: block.id });

    await ok('addPersonalDetail', { key: 'birthday' });
    expect(await ok('personalDetails')).toMatchObject([{ added: true }, {}, {}]);

    const viewer = await teammate(ctx, base, 'viewer');
    for (const op of ['savedBlocks', 'personalDetails']) expect(await viewer(op)).toBe(200);
    expect(await viewer('folders', { kind: 'form' })).toBe(200);
    for (const [op, args] of Object.entries({
      createSavedBlock: { block: { name: 'x', body: 'x' } },
      updateSavedBlock: { id: 'x', block: {} },
      deleteSavedBlock: { id: 'x' },
      createFolder: { name: 'x' },
      renameFolder: { id: 'x', name: 'x' },
      deleteFolder: { id: 'x' },
      moveToFolder: { kind: 'email', id: 'x' },
      addPersonalDetail: { key: 'gender' },
      preferenceLink: { contactId: 'x' },
    }))
      expect([op, await viewer(op, args)]).toEqual([op, 403]);
  });
});

describe('checks and previews', () => {
  it('shows an email as one person gets it, with nothing tracked', async () => {
    const { ok, ctx, ids, template } = await setup();
    saveSettings(ctx, { ...BUSINESS, publicBaseUrl: 'https://go.bloom.example' });
    const pic = await ok<{ id: string }>('addEmailPicture', {
      name: 'dot.gif',
      data: 'R0lGODlhAQABAAAAACwAAAAAAQABAAA=',
    });
    const t = await template(
      `Hello {{firstName}}\n\n![Dot](sam:${pic.id})\n\n[Shop](https://bloom.example)`,
      { kind: 'marketing' },
    );
    const seen = await ok<Record<'subject' | 'snippet' | 'html', string>>('inboxPreview', {
      templateId: t.id,
      contactId: ids.ann,
    });
    expect(seen).toMatchObject({ subject: 'S', from: { name: 'Bloom' } });
    expect(seen.snippet).toMatch(/^Hello /);
    expect(seen.html).toContain('data:image/gif;base64,');
    expect(seen.html).toContain('href="https://bloom.example"');
    expect(seen.html).not.toMatch(/\/t\/[oc]\//);
    expect(
      ctx.db.prepare('SELECT count(*) FROM messages WHERE template_id = ?').pluck().get(t.id),
    ).toBe(0);
    expect(await ok('emailCheck', { templateId: t.id })).toMatchObject({ kilobytes: 1 });
    expect(await ok<{ url: string }>('preferenceLink', { contactId: ids.ann })).toMatchObject({
      url: expect.stringMatching(/^https:\/\/go\.bloom\.example\/u\//) as string,
    });
    expect(await ok('suggestedProducts', { contactId: ids.ann })).toBeInstanceOf(Array);
  });
});

describe('details of a deal', () => {
  it('says which is used, and lets another be chosen', async () => {
    const { ok, call, ctx, sent, template } = await setup();
    const cat = createContact(ctx, { email: 'cat@x.example' });
    const t = await template('About {{deal.name}}');
    expect(await ok('previewEmail', { templateId: t.id, contactId: cat.id })).toMatchObject({
      deal: null,
      problem: expect.stringContaining('no open deal') as string,
    });
    const a = createDeal(ctx, { name: 'Wedding', contactId: cat.id });
    ctx.advance(1000);
    const b = createDeal(ctx, { name: 'Party', contactId: cat.id });
    const args = { templateId: t.id, contactId: cat.id };
    expect(await ok('previewEmail', args)).toMatchObject({ deal: { id: b.id }, problem: null });
    expect(await ok('previewEmail', { ...args, dealId: a.id })).toMatchObject({
      text: 'About Wedding',
    });
    expect(await ok('emailRecords', { contactId: cat.id })).toMatchObject({
      deals: [{ id: b.id }, { id: a.id }],
      tickets: [],
    });
    expect(await ok('sendEmail', { ...args, dealId: a.id })).toMatchObject({ dealId: a.id });
    expect(sent[0]?.text).toBe('About Wedding');
    expect((await call('sendEmail', { ...args, dealId: 'other' })).status).toBe(400);
  });

  it('never sends someone details that are hidden from them', async () => {
    const { ctx, base, sent, template } = await setup();
    defineCustomField(ctx, { objectType: 'deal', key: 'margin', label: 'Margin', type: 'text' });
    const role = saveRole(ctx, {
      name: 'Seller',
      permissions: ['write', 'send'],
      sees: 'own',
      hiddenFields: ['deal.amount'],
    });
    const person = (name: string) =>
      createUser(ctx, { email: `${name}@bloom.example`, name, role: 'staff', password: PASSWORD });
    const [bo, dee] = [person('bo'), person('dee')];
    updateUser(ctx, bo.id, { role: role.id });
    const stageId = ensureDefaultPipeline(ctx).stages[0]?.id ?? '';
    const cat = createContact(ctx, { email: 'cat@x.example', ownerId: bo.id });
    const deal = { contactId: cat.id, stageId };
    const mine = createDeal(ctx, { ...deal, name: 'Mine', amount: 900, ownerId: bo.id });
    ctx.advance(1000);
    const hers = createDeal(ctx, { ...deal, name: 'Secret', ownerId: dee.id });
    const call = await signIn(base, 'bo@bloom.example');
    const send = async (body: string, more: Record<string, unknown> = {}) =>
      call('sendEmail', { templateId: (await template(body)).id, contactId: cat.id, ...more });

    // Not the newest deal, which is someone else's, but the newest they can see.
    expect((await send('{{deal.name}} 1')).body.result).toMatchObject({ dealId: mine.id });
    expect(sent[0]?.text).toBe('Mine 1');
    expect((await send('{{deal.name}} 2', { dealId: hers.id })).status).toBe(404);
    const money = await send('{{deal.name}} for {{deal.amount}}');
    expect(money.status).toBe(403);
    expect(money.body.error?.message).toContain('hidden from you');
    expect((await send('{{ticket.subject | your question}}')).status).toBe(200);
    expect(sent.map((e) => e.text)).toEqual(['Mine 1', 'your question']);
  });
});

describe('sending to a list', () => {
  it('tests up to four subject lines on equal shares, or sends at each one’s best hour', async () => {
    const { ok, call, ctx, sent, registry, template } = await setup();
    const list = createHandPickedList(ctx, { name: 'Regulars' });
    const people = Array.from({ length: 8 }, (_, i) =>
      createContact(ctx, { email: `p${String(i)}@x.example` }),
    );
    for (const p of people)
      subscribe(ctx, p.id, { channel: 'email', source: 'test', basis: 'consent' });
    addToList(ctx, { id: list.id, contactIds: people.map((p) => p.id) });
    const t = await template('Hi', { kind: 'marketing' });
    const base = { templateId: t.id, segmentId: list.id };
    expect((await call('sendCampaign', { ...base, subjects: ['S'] })).status).toBe(400);
    expect((await call('sendCampaign', { ...base, subjects: ['B', 'C', 'D', 'E'] })).status).toBe(
      400,
    );
    const clash = await call('sendCampaign', { ...base, subjects: ['B'], bestTime: true });
    expect(clash.body.error?.message).toContain('can’t wait for a winning subject');

    await ok('sendCampaign', { ...base, subjects: ['B', 'C', 'D'], testPercent: 100 });
    await tick(ctx, registry);
    expect(sent).toHaveLength(8);
    expect(sent.every((e) => ['S', 'B', 'C', 'D'].includes(e.subject))).toBe(true);
    expect(await ok('emailResults', { id: t.id })).toMatchObject({
      subjectTest: { verdict: 'too_little' },
    });

    const reader = people[0]?.id ?? '';
    for (const day of ['01', '02', '03', '04'])
      recordEvent(ctx, {
        type: 'email.opened',
        contactId: reader,
        source: 'tracking',
        occurredAt: `2026-01-${day}T06:10:00.000Z`,
      });
    expect(await ok('bestTimes', { segmentId: list.id })).toBeTypeOf('object');
    const second = await template('Again', { kind: 'marketing' });
    await ok('sendCampaign', { ...base, templateId: second.id, bestTime: true });
    await tick(ctx, registry);
    ctx.advance(25 * 3_600_000);
    await tick(ctx, registry);
    expect(sent.filter((e) => e.text.startsWith('Again'))).toHaveLength(8);
  });
});
