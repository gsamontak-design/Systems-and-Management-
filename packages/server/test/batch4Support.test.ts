import { describe, expect, it } from 'vitest';
import {
  createAsset,
  createContact,
  createTicket,
  defineCustomField,
  getTicket,
  initWorkspace,
  saveSettings,
  setPlace,
  setUserAccess,
  updateTicket,
  type ChatModel,
  type OutgoingEmail,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

interface Id {
  id: string;
}
const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St',
};
const says = (...answers: unknown[]): ChatModel => ({
  name: 'fake',
  chat: () => {
    const a = answers.length > 1 ? answers.shift() : answers[0];
    return Promise.resolve({
      content: typeof a === 'string' ? a : JSON.stringify(a),
      toolCalls: [],
    });
  },
});

/** Signs in someone on the staff who sees only their own. */
async function limited(ctx: Parameters<typeof teammate>[0], base: string) {
  const call = await teammate(ctx, base, 'staff');
  const id = ctx.db.prepare("SELECT id FROM users WHERE role = 'staff'").pluck().get() as string;
  setUserAccess(ctx, id, { sees: 'own', team: null });
  return { call, id };
}

describe('tickets of their own kind', () => {
  it('asks for the details a kind needs before it is solved, and keeps views and plans', async () => {
    const { ctx, ok, call, base } = await owner();
    const viewer = await teammate(ctx, base, 'viewer');
    defineCustomField(ctx, { objectType: 'ticket', key: 'serial', label: 'Serial', type: 'text' });
    const kind = await ok<Id>('saveTicketType', {
      type: { name: 'Repair', fields: [{ key: 'serial', required: true }] },
    });
    expect(await viewer('ticketTypes')).toBe(200);
    expect(await viewer('saveTicketType', { type: { name: 'x', fields: [] } })).toBe(403);
    const t = await ok<Id>('createTicket', {
      ticket: { subject: 'Broken', channel: 'manual', typeId: kind.id },
    });
    const solve = { id: t.id, patch: { status: 'solved' } };
    const refused = await call('updateTicket', solve);
    expect(refused.status).not.toBe(200);
    expect(refused.body.error?.message).toContain('Serial');
    const reply = { body: 'Done', status: 'solved' };
    expect((await call('replyToTicket', { id: t.id, reply })).status).not.toBe(200);
    await ok('saveTicketFields', { id: t.id, custom: { serial: 'A1' } });
    expect(await ok('ticketFields', { id: t.id })).toMatchObject({ custom: { serial: 'A1' } });
    await ok('updateTicket', solve);

    const rule = await ok<Id>('savePlanRule', {
      rule: {
        name: 'Repairs',
        conditions: [{ fact: 'type', how: 'is', value: kind.id }],
        steps: ['Order the part'],
      },
    });
    expect(await ok('planRules')).toHaveLength(1);
    await ok('deletePlanRule', { id: rule.id });
    await ok('saveView', { view: { screen: 'tickets', name: 'Mine', settings: { who: 'me' } } });
    expect(await ok('savedViews', { screen: 'tickets' })).toMatchObject([{ name: 'Mine' }]);
    await ok('deleteTicketType', { id: kind.id });
    expect(await ok('ticketTypes')).toEqual([]);
  });

  it('stops an answer when someone wrote meanwhile, unless it is wanted', async () => {
    const { ctx, ok, call, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const t = await ok<Id>('createTicket', { ticket: { subject: 'Hi', channel: 'manual' } });
    expect(await staff('ticketPresence', { id: t.id, writing: true })).toBe(200);
    expect(await ok('ticketPresence', { id: t.id, writing: false })).toMatchObject({
      others: [{ name: 'staff', writing: true }],
    });
    expect(await staff('replyToTicket', { id: t.id, reply: { body: 'A' } })).toBe(200);
    const reply = { body: 'B', internal: false, seen: null };
    const r = await call('replyToTicket', { id: t.id, reply });
    expect(r.status).toBe(409);
    expect(r.body.error?.message).toContain('send anyway');
    await ok('replyToTicket', { id: t.id, reply: { ...reply, anyway: true } });
  });

  it('starts a ticket from the equipment it is about', async () => {
    const { ctx, ok } = await owner();
    const ann = createContact(ctx, { firstName: 'Ann' });
    const boiler = createAsset(ctx, { name: 'Boiler', kind: 'Boiler', contactId: ann.id });
    const t = await ok<Id>('createTicket', {
      ticket: { subject: 'Problem with Boiler', channel: 'manual', assetId: boiler.id },
    });
    expect(getTicket(ctx, t.id)).toMatchObject({ contactId: ann.id, assetId: boiler.id });
  });
});

describe('checking a caller', () => {
  it('never answers with the code or the answer, nor logs them', async () => {
    const sent: OutgoingEmail[] = [];
    const { ctx, ok, call } = await owner({
      channels: {
        email: {
          send: (m) => {
            sent.push(m);
            return Promise.resolve({ providerMessageId: 'p' });
          },
        },
      },
    });
    saveSettings(ctx, BUSINESS);
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
    const about = { contactId: ann.id };
    const check = await call('sendCallerCode', { ...about, method: 'email' });
    const code = /\b\d{6}\b/.exec(sent[0]?.text ?? '')?.[0] ?? 'none';
    expect(JSON.stringify(check.body)).not.toContain(code);
    expect((await call('sendCallerCode', { ...about, method: 'post' })).status).toBe(400);
    const { id } = check.body.result as Id;
    expect(await ok('answerCallerCheck', { id, secretAnswer: code })).toMatchObject({
      status: 'passed',
    });
    await ok('setCallerQuestion', { ...about, question: 'Pet?', secretAnswer: 'Tibbles' });
    const asked = await ok<Id>('askCallerQuestion', about);
    await ok('answerCallerCheck', { id: asked.id, secretAnswer: 'tibbles' });
    const view = JSON.stringify(await ok('callerChecks', about));
    expect(view).toContain('Pet?');
    expect(view.toLowerCase()).not.toContain('tibbles');
    const log = JSON.stringify(
      (
        ctx.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '*fts*'")
          .pluck()
          .all() as string[]
      ).map((t) => ctx.db.prepare(`SELECT * FROM ${t}`).all()),
    ).toLowerCase();
    expect(log).not.toContain('tibbles');
    await ok('setCallerQuestion', { ...about, question: null });
    expect(await ok('callerChecks', about)).toMatchObject({ question: null });
  });

  it('is only for customers someone may see', async () => {
    const { ctx, base } = await owner();
    const { call, id } = await limited(ctx, base);
    const mine = createContact(ctx, { firstName: 'Mine', ownerId: id });
    const other = createContact(ctx, { firstName: 'Other' });
    const question = { question: 'Pet?', secretAnswer: 'Rex' };
    expect(await call('setCallerQuestion', { contactId: mine.id, ...question })).toBe(200);
    expect(await call('setCallerQuestion', { contactId: other.id, ...question })).toBe(404);
    expect(await call('callerChecks', { contactId: other.id })).toBe(404);
    expect(await call('askCallerQuestion', { contactId: other.id })).toBe(404);
  });
});

describe('what the AI notices', () => {
  it('is off until the owner turns it on, and then reads one ticket at a time', async () => {
    const { ctx, ok, base } = await owner({ model: says({ mood: 'calm', intent: 'thanks' }) });
    const staff = await teammate(ctx, base, 'staff');
    ctx.db.prepare("UPDATE tickets SET status = 'closed'").run();
    const t = createTicket(ctx, { subject: 'Again!', channel: 'email', body: 'Broken again' });
    const bg = createBackground(ctx, {
      model: null,
      chatModel: says({ mood: 'angry', intent: 'problem' }),
    });
    expect(await staff('setTicketMood', { on: true })).toBe(403);
    await ok('setTicketMood', { on: true });
    expect(await ok('ticketMoodSetting')).toEqual({ on: true });
    await bg.runJob('moods');
    bg.stop();
    expect(await ok('ticketHints', { ids: [t.id] })).toMatchObject({ [t.id]: { mood: 'angry' } });
    expect(await ok('ticket', { id: t.id })).toMatchObject({ hint: { mood: 'angry' } });
    expect(await ok('tickets', { upset: true })).toMatchObject({ items: [{ id: t.id }] });
    await ok('dismissTicketHint', { id: t.id });
    expect(await ok('ticketHints', { ids: [t.id] })).toEqual({});
    expect(await ok('ticketHints')).toEqual({});
    expect(await ok('readTicketMood', { id: t.id })).toMatchObject({ mood: 'calm' });
  });

  it('proposes groups and drafts an article; people link and publish', async () => {
    const { ctx, ok, call, base } = await owner({
      model: says({ groups: [] }, 'Title: How?\n\nLike this.'),
    });
    const a = createTicket(ctx, { subject: 'Blank', channel: 'email', body: 'x' });
    const b = createTicket(ctx, { subject: 'White', channel: 'email', body: 'x' });
    expect(await ok('findTicketGroups')).toMatchObject({ groups: [] });
    await ok('linkTicketGroup', { mainId: a.id, ticketIds: [b.id] });
    expect(getTicket(ctx, b.id).problemId).toBe(a.id);
    expect((await call('linkTicketGroup', { mainId: a.id, ticketIds: 'x' })).status).toBe(400);
    await ok('replyToTicket', { id: a.id, reply: { body: 'Reload the page' } });
    updateTicket(ctx, a.id, { status: 'solved' });
    expect(await ok('draftTicketArticle', { id: a.id })).toMatchObject({
      title: 'How?',
      body: 'Like this.',
    });
    // Both read across customers, so not for someone who sees only their own.
    const { call: few } = await limited(ctx, base);
    expect(await few('findTicketGroups')).toBe(403);
    expect(await few('linkTicketGroup', { mainId: a.id, ticketIds: [b.id] })).toBe(403);
  });
});

describe('major problems, visits, mileage and the timeline', () => {
  it('leads a major problem from start to look back', async () => {
    const { ctx, ok, base } = await owner();
    const viewer = await teammate(ctx, base, 'viewer');
    const { meId } = await ok<{ meId: string }>('teamMembers');
    const t = createTicket(ctx, { subject: 'All down', channel: 'manual' });
    await ok('startMajorProblem', { id: t.id, leadId: meId });
    expect(await viewer('majorProblems')).toBe(200);
    expect(await viewer('cancelMajorProblem', { id: t.id })).toBe(403);
    await ok('cancelMajorProblem', { id: t.id });
    await ok('startMajorProblem', { id: t.id, leadId: meId });
    await ok('setMajorLead', { id: t.id, leadId: meId });
    expect(
      await ok('updateMajorProblem', { id: t.id, update: { message: 'Looking' } }),
    ).toMatchObject({ live: null });
    const update = { message: 'Over', onStatusPage: true, publicTitle: 'Down', over: true };
    // No website connected, so nothing went online.
    expect(await ok('updateMajorProblem', { id: t.id, update })).toMatchObject({
      live: false,
      problem: { endedAt: expect.any(String) as string },
    });
    const review = { cause: 'a', wentWell: 'b', changeNext: 'c' };
    await ok('reviewMajorProblem', { id: t.id, review });
    expect(await ok('majorProblems')).toMatchObject([{ reviewedBy: 'Sam', cause: 'a' }]);
  });

  it('plans, orders, photographs and signs visits', async () => {
    const workspace = initWorkspace(tempDir('visits'), { name: 'T' });
    const { ctx, ok, call } = await owner({ workspace });
    const day = '2026-12-07';
    const make = async (lng: number) => {
      const c = createContact(ctx, { firstName: `C${String(lng)}` });
      setPlace(ctx, { type: 'contact', id: c.id, text: `51, ${String(lng)}` });
      return (await ok<Id>('createFieldJob', { job: { title: c.firstName, day, contactId: c.id } }))
        .id;
    };
    const [x, y, z] = [await make(1), await make(3), await make(2)];
    const { meId } = await ok<{ meId: string }>('teamMembers');
    interface List {
      jobs: { id: string; userId: string }[];
      km: number;
    }
    const before = await ok<List>('fieldJobs', { day });
    expect(before.jobs[0]?.userId).toBe(meId);
    const plan = await ok<{ km: number }>('planVisitOrder', { ids: before.jobs.map((j) => j.id) });
    const after = await ok<List>('fieldJobs', { day, userId: meId });
    expect(after.km).toBeLessThan(before.km);
    expect(after.km).toBeCloseTo(plan.km);
    await ok('setVisitOrder', { ids: [z, y, x] });
    expect((await ok<List>('fieldJobs', { day })).jobs.map((j) => j.id)).toEqual([z, y, x]);
    await ok('updateFieldJob', { id: x, patch: { atTime: '10:00' } });
    await ok('addJobPhoto', { id: x, name: 'a.png', data: 'aGk=' });
    await ok('finishFieldJob', { id: x, finish: { workDone: 'Fixed', signedName: 'Ann' } });
    expect((await call('updateFieldJob', { id: x, patch: { title: 'b' } })).status).toBe(409);
    expect(await ok('fieldJob', { id: x })).toMatchObject({ status: 'done', signedName: 'Ann' });
    await ok('reopenFieldJob', { id: x });
    await ok('deleteFieldJob', { id: x });
    expect((await call('fieldJobFromBooking', { bookingId: 'none' })).status).toBe(404);
  });

  it('shows someone limited their own visits, without customers hidden from them', async () => {
    const { ctx, ok, base } = await owner();
    const { call, id } = await limited(ctx, base);
    const other = createContact(ctx, { firstName: 'Secretname' });
    const job = { title: 'x', day: '2026-12-07', contactId: other.id };
    const theirs = await ok<Id>('createFieldJob', { job: { ...job, userId: id } });
    const mine = await ok<Id>('createFieldJob', { job });
    expect(await call('fieldJob', { id: theirs.id })).toBe(200);
    expect(await call('fieldJob', { id: mine.id })).toBe(404);
    expect(await call('updateFieldJob', { id: mine.id, patch: { title: 'y' } })).toBe(404);
    expect(await call('setVisitOrder', { ids: [theirs.id, mine.id] })).toBe(404);
    expect(await call('finishFieldJob', { id: theirs.id, finish: { workDone: 'ok' } })).toBe(200);
    const user = ctx.db.prepare('SELECT count(*) FROM field_jobs').pluck().get();
    expect(user).toBe(2);
  });

  it('claims mileage at the rate the owner set', async () => {
    const { ctx, ok, call, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const journey = { from: 'Shop', to: 'Ann', distance: 10 };
    expect(await ok('mileageRate')).toEqual({ rate: null });
    expect((await call('claimMileage', { journey })).status).toBe(409);
    expect(await staff('saveMileageRate', { rate: { unit: 'km', rate: 0.3 } })).toBe(403);
    await ok('saveMileageRate', { rate: { unit: 'km', rate: 0.3 } });
    const e = await ok<Id>('claimMileage', { journey });
    expect(await ok('correctMileage', { id: e.id, distance: 20 })).toMatchObject({
      amountCents: 600,
      mileage: { by: 'Sam', unit: 'km' },
    });
  });

  it('moves tasks on the timeline', async () => {
    const { ok } = await owner();
    const p = await ok<Id>('createProject', { project: { name: 'Garden' } });
    const t = await ok<Id>('createTask', { task: { title: 'Dig', projectId: p.id } });
    await ok('setTaskDates', { id: t.id, dates: { startsOn: '2026-12-08', endsOn: '2026-12-09' } });
    expect(await ok('projectTimeline', { projectId: p.id })).toMatchObject([
      { name: 'Garden' },
      { name: 'Dig', startsOn: '2026-12-08', endsOn: '2026-12-09' },
    ]);
    expect(await ok<Id[]>('projectTimeline')).toHaveLength(1);
  });
});
