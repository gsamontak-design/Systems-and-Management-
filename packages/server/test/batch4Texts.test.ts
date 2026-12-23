import { describe, expect, it } from 'vitest';
import {
  addToList,
  createContact,
  createHandPickedList,
  createUser,
  getUser,
  initWorkspace,
  listMail,
  receiveSms,
  saveSettings,
  saveSmsAccount,
  setUserAccess,
  subscribe,
  takeTextsIn,
  updateContact,
  type Ctx,
  type OutgoingSms,
  type SmsTransport,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { mayUse } from '../src/limited.js';
import { OPERATIONS } from '../src/api.js';
import { owner, teammate } from './kit.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40)]);

function pretend() {
  const sent: OutgoingSms[] = [];
  const sms: SmsTransport = {
    send: (m) => {
      sent.push(m);
      return Promise.resolve({ providerMessageId: `SM${String(sent.length)}` });
    },
    templates: () =>
      Promise.resolve([
        {
          id: `HX${'a'.repeat(32)}`,
          name: 'offer',
          language: 'en',
          body: 'Hello',
          variables: {},
          status: 'approved',
          category: null,
        },
      ]),
    delivery: () => Promise.resolve({ result: 'delivered', reason: null }),
    media: () => Promise.resolve(PNG),
  };
  return { sms, sent };
}

function ready(ctx: Ctx) {
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Etc/GMT-12', // Noon at the test clock's midnight.
    defaultCurrency: 'GBP',
  });
  const ann = createContact(ctx, { firstName: 'Ann', phone: '+447700900100' });
  subscribe(ctx, ann.id, { channel: 'sms', basis: 'consent', source: 'till' });
  const list = createHandPickedList(ctx, { name: 'Texters' });
  addToList(ctx, { id: list.id, contactIds: [ann.id] });
  return { ann, list };
}

describe('texts over the app API', () => {
  it('writes, checks, sends and follows a text to a list', async () => {
    const { sms, sent } = pretend();
    const { ctx, ok, call, base } = await owner({ channels: { sms } });
    const { ann, list } = ready(ctx);
    expect(await ok('textCampaigns')).toMatchObject({ campaigns: [], connected: false });
    await ok('saveTextPrices', { prices: { sms: 0.05, whatsapp: null } });
    const c = await ok<{ id: string }>('saveTextCampaign', {
      campaign: { name: 'Spring', via: 'sms', segmentId: list.id, body: 'Hi' },
    });
    await ok('saveTextCampaign', {
      id: c.id,
      campaign: { name: 'Spring', via: 'sms', segmentId: list.id, body: 'Hi {{firstName}}' },
    });
    expect(await ok('textCampaign', { id: c.id })).toMatchObject({
      preview: { willGet: 1, costCents: 5 },
      results: null,
    });
    expect(await ok('whatsappTemplates')).toHaveLength(1);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('textCampaigns')).toBe(200);
    expect(await viewer('startTextCampaign', { id: c.id })).toBe(403);
    await ok('startTextCampaign', { id: c.id });
    await ok('changeTextCampaign', { id: c.id, what: 'pause' });
    expect((await call('changeTextCampaign', { id: c.id, what: 'x' })).status).toBe(400);
    await ok('changeTextCampaign', { id: c.id, what: 'stop' });
    expect(await ok('textCampaign', { id: c.id })).toMatchObject({ preview: null, results: {} });
    await ok('deleteTextCampaign', { id: c.id });
    expect(sent).toEqual([]);

    // One person: the text they get also shows in the inbox.
    await ok('sendText', { contactId: ann.id, text: 'Ready to collect' });
    expect(listMail(ctx, { status: 'done' }).items[0]).toMatchObject({ channel: 'sms' });
  });

  it('answers texts, knows unknown numbers, and keeps age checks', async () => {
    const { sms, sent } = pretend();
    const workspace = initWorkspace(tempDir('texts'), { name: 'Bloom' });
    const { ctx, ok, call } = await owner({ channels: { sms }, workspace });
    const { ann } = ready(ctx);
    takeTextsIn(ctx);
    const text = (from: string, key: string) =>
      receiveSms(ctx, { from, text: 'Hello', key, at: ctx.now() });
    text('+447700900100', 'a');
    text('+15550001111', 'b');
    text('+15550002222', 'c');
    takeTextsIn(ctx);
    const inbox = await ok<{ items: { id: string }[] }>('inbox', { filter: { channel: 'sms' } });
    const id = inbox.items[0]?.id ?? '';
    await ok('replyToText', { id, reply: { body: 'Hi Ann' } });
    expect(sent.at(-1)).toMatchObject({ text: 'Hi Ann', to: '+447700900100' });
    expect(await ok('textDetails', { id })).toMatchObject({ files: [] });
    expect((await call('textFile', { id: 'x' })).status).toBe(404);
    const held = await ok<{ id: string; phone: string }[]>('heldTexts');
    const by = (p: string) => ({ id: held.find((h) => h.phone === p)?.id });
    await ok('keepHeldText', { ...by('+15550001111'), who: { firstName: 'Dee' } });
    await ok('dropHeldText', by('+15550002222'));
    expect(await ok('heldTexts')).toEqual([]);

    expect(await ok('ageCheck', { contactId: ann.id })).toBeNull();
    await ok('recordAge', {
      contactId: ann.id,
      age: { minAge: 18, confirmed: true, words: 'Showed a passport' },
    });
    expect(await ok('ageCheck', { contactId: ann.id })).toMatchObject({ status: 'confirmed' });
    await ok('removeAgeCheck', { contactId: ann.id });
    await ok('keepBirthDates', { on: true });
    expect(await ok('consent', { contactId: ann.id })).toMatchObject([
      { channel: 'email' },
      { channel: 'sms' },
      { channel: 'whatsapp', address: '+447700900100' },
    ]);
    await ok('subscribe', {
      contactId: ann.id,
      subscription: { channel: 'whatsapp', basis: 'consent', source: 'Shop' },
    });
  });

  it('says what is missing without Twilio, and lets limited people reach only their own', async () => {
    const { ctx, ok, call, ids } = await owner();
    const { ann, list } = ready(ctx);
    const c = await ok<{ id: string }>('saveTextCampaign', {
      campaign: { name: 'X', via: 'sms', segmentId: list.id, body: 'Hi' },
    });
    expect((await call('startTextCampaign', { id: c.id })).body.error?.message).toMatch(
      'Connect Twilio',
    );
    const kim = createUser(ctx, {
      name: 'Kim',
      email: 'kim@bloom.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    setUserAccess(ctx, kim.id, { sees: 'own', team: null });
    const limited = getUser(ctx, kim.id);
    const may = (op: string) => mayUse(limited, op, OPERATIONS[op] as never);
    expect(['replyToText', 'recordAge', 'spendPoints', 'adjustPoints'].map(may)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(['startTextCampaign', 'keepHeldText', 'createPartner', 'recordPayout'].map(may)).toEqual(
      [false, false, false, false],
    );
    updateContact(ctx, ann.id, { ownerId: kim.id });
    const login = await call('login', {
      email: 'kim@bloom.example',
      password: 'correct horse battery',
    });
    expect(login.status).toBe(200);
    const note = (contactId: string) =>
      call('recordAge', { contactId, age: { minAge: 18, confirmed: true, words: 'Saw a card' } });
    expect((await note(ann.id)).status).toBe(200);
    expect((await note(Object.values(ids)[0] ?? '')).status).not.toBe(200);
  });
});

it('sends, follows and collects in the background', async () => {
  const ctx = makeCtx();
  const { sms, sent } = pretend();
  const { ann, list } = ready(ctx);
  const bg = createBackground(ctx, {
    model: null,
    workspace: initWorkspace(tempDir('texts-bg'), { name: 'Bloom' }),
    deps: { makeSms: () => sms },
  });
  await expect(async () => bg.sms.templates?.()).rejects.toThrow('Connect Twilio');
  expect(await bg.sms.delivery?.('x')).toBeNull();
  expect(await bg.sms.media?.('x')).toBeNull();
  saveSmsAccount(ctx, {
    provider: 'twilio',
    accountSid: `AC${'b'.repeat(32)}`,
    authToken: 'f'.repeat(32),
    from: '+447700900000',
  });
  expect(await bg.sms.templates?.()).toHaveLength(1);
  const { saveTextCampaign, startTextCampaign, textCampaignResults, textDetails } =
    await import('@sam/core');
  const boss = createUser(ctx, {
    name: 'Sam',
    email: 'sam@bloom.example',
    role: 'owner',
    password: 'correct horse battery',
  });
  const c = saveTextCampaign(ctx, { name: 'A', via: 'sms', segmentId: list.id, body: 'Hi' });
  await startTextCampaign(ctx, bg.sms, c.id, boss);
  takeTextsIn(ctx);
  receiveSms(ctx, {
    from: ann.phone ?? '',
    text: '',
    key: 'p',
    at: ctx.now(),
    media: ['https://api.twilio.com/x'],
  });
  takeTextsIn(ctx);
  await bg.runJob('texts');
  expect(sent).toHaveLength(1);
  expect(textCampaignResults(ctx, c.id)).toMatchObject({ sent: 1, delivered: 1 });
  const inbox = listMail(ctx, { channel: 'sms' }).items[0]?.id ?? '';
  expect(textDetails(ctx, inbox).files).toMatchObject([{ status: 'ready' }]);
  bg.stop();
});

describe('rewards over the app API', () => {
  it('runs points and partners', async () => {
    const { ctx, ok, call } = await owner();
    const { ann } = ready(ctx);
    const bob = createContact(ctx, { firstName: 'Bob', email: 'bob@mail.example' });
    await ok('saveLoyalty', {
      settings: { on: true, pointsPerUnit: 1, centsPerPoint: 1, expireMonths: null },
    });
    await ok('adjustPoints', { contactId: ann.id, change: { points: 200, note: 'Welcome' } });
    const inv = await ok<{ id: string }>('createInvoice', {
      invoice: { contactId: ann.id, lines: [{ name: 'Roses', quantity: 1, unitPrice: 5 }] },
    });
    await ok('issueInvoice', { id: inv.id });
    expect(await ok('invoicePoints', { invoiceId: inv.id })).toMatchObject({ most: 200 });
    expect(await ok('spendPoints', { invoiceId: inv.id, points: 150 })).toMatchObject({
      balanceCents: 350,
    });
    expect(await ok('contactPoints', { contactId: ann.id })).toMatchObject({ points: 50 });
    expect(await ok('loyalty')).toMatchObject({ openPoints: 50 });

    const p = await ok<{ id: string }>('createPartner', {
      partner: { contactId: ann.id, reward: 'percent', value: 10, everySale: false },
    });
    await ok('updatePartner', { id: p.id, patch: { value: 20 } });
    await ok('addReferral', { partnerId: p.id, contactId: bob.id });
    expect(await ok('partners')).toMatchObject([{ people: 1, value: 20 }]);
    await ok('removeReferral', { contactId: bob.id });
    expect(await ok('partner', { id: p.id })).toMatchObject({ people: [] });
    expect((await call('recordPayout', { id: p.id, payout: { amount: 5 } })).status).toBe(400);
  });
});
