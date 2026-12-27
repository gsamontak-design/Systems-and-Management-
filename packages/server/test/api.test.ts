import type { AddressInfo } from 'node:net';
import { request, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addSampleData,
  listAudit,
  listInvoices,
  listTasks,
  seedEvalWorkspace,
  builtInActions,
  queueChange,
  createUser,
  totpCode,
  totpStep,
  type User,
  type ChatModel,
  type ChatReply,
} from '@sam/core';
import { createSamServer } from '../src/server.js';
import { OPERATIONS, type AppOptions } from '../src/api.js';
import { makeCtx, type TestCtx } from '../../core/test/helpers.js';

const PW = 'correct horse battery';
let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running === undefined) return;
  await new Promise<void>((resolve) => {
    running.close(() => {
      resolve();
    });
  });
});

async function start(ctx: TestCtx, app: AppOptions = {}): Promise<string> {
  server = createSamServer({ ctx, app });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}

interface Answer {
  status: number;
  body: { result?: unknown; error?: { code: string; message: string } } & Record<string, unknown>;
  cookie: string | null;
}

/** A browser tab of SAM's screens: keeps the session cookie between calls. */
function client(base: string) {
  let cookie = '';
  const call = async (
    op: string,
    args: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): Promise<Answer> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SAM-Request': '1',
        ...(cookie === '' ? {} : { Cookie: cookie }),
        ...headers,
      },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    // A file to save is no JSON.
    const isJson = res.headers.get('content-type')?.includes('json') === true;
    const body = (isJson ? await res.json() : { result: await res.text() }) as Answer['body'];
    return { status: res.status, body, cookie: set };
  };
  /** Calls an operation that must work, and returns its result. */
  const ok = async <T = Record<string, unknown>>(
    op: string,
    args: Record<string, unknown> = {},
  ) => {
    const r = await call(op, args);
    if (r.status !== 200) throw new Error(`${op} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.result as T;
  };
  return { call, ok };
}

function scripted(...replies: ChatReply[]): ChatModel {
  return {
    name: 'scripted',
    chat: () => Promise.resolve(replies.shift() ?? { content: 'Done.', toolCalls: [] }),
  };
}

async function signedIn(app: AppOptions = {}) {
  const ctx = makeCtx();
  const ids = seedEvalWorkspace(ctx);
  const base = await start(ctx, app);
  const sam = client(base);
  expect((await sam.call('needsSetup')).body).toEqual({ needsSetup: true });
  const setup = await sam.call('setup', { email: 'sam@bloom.example', name: 'Sam', password: PW });
  expect(setup.status).toBe(200);
  return { ctx, ids, base, sam };
}

describe('the app API: signing in', () => {
  it('sets up the first owner once, then signs people in and out with a safe cookie', async () => {
    const { base, sam } = await signedIn();
    const me = await sam.ok<{ user: { email: string; role: string }; operations: string[] }>('me');
    expect(me.user).toMatchObject({ email: 'sam@bloom.example', role: 'owner' });
    expect(me.user).not.toHaveProperty('passwordHash');
    expect(me.operations).toContain('users');

    // Setup only works once.
    const again = await client(base).call('setup', {
      email: 'eve@evil.example',
      name: 'Eve',
      password: PW,
    });
    expect(again.status).toBe(409);
    expect((await sam.call('needsSetup')).body).toEqual({ needsSetup: false });

    const tab = client(base);
    expect((await tab.call('me')).status).toBe(401);
    const wrong = await tab.call('login', { email: 'sam@bloom.example', password: 'nope' });
    expect(wrong.status).toBe(401);
    const login = await tab.call('login', { email: 'SAM@bloom.example', password: PW });
    expect(login.status).toBe(200);
    expect(login.cookie).toMatch(
      /^sam_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=1209600$/,
    );
    expect(login.body.operations).toContain('contacts');
    expect((await tab.call('me')).status).toBe(200);

    const out = await tab.call('logout');
    expect(out.cookie).toContain('Max-Age=0');
    expect((await tab.call('me')).status).toBe(401);
    // Logging out without a session is harmless.
    expect((await client(base).call('logout')).status).toBe(200);
  });

  it('two-step sign-in: set up, sign in with a code, reset, and require it for everyone', async () => {
    const { ctx, base, sam } = await signedIn();
    const code = (secret: string) => totpCode(secret, totpStep(ctx.now()));
    const { secret, uri } = await sam.ok<{ secret: string; uri: string }>('startTwoStep');
    expect(uri).toMatch(/^otpauth:\/\/totp\/SAM%3Asam%40bloom\.example\?secret=/);
    expect((await sam.call('confirmTwoStep', { code: '000000' })).status).toBe(400);
    const on = await sam.ok<{ recoveryCodes: string[] }>('confirmTwoStep', { code: code(secret) });
    expect(on.recoveryCodes).toHaveLength(10);
    expect(await sam.ok('twoStepStatus')).toMatchObject({ on: true, recoveryCodesLeft: 10 });

    // Signing in asks for the code after the right password, and sets no cookie until then.
    const tab = client(base);
    const step1 = await tab.call('login', { email: 'sam@bloom.example', password: PW });
    expect(step1.status).toBe(200);
    expect(step1.body).toEqual({ needsCode: true });
    expect(step1.cookie).toBeNull();
    expect((await tab.call('me')).status).toBe(401);
    const bad = await tab.call('login', { email: 'sam@bloom.example', password: PW, code: '1' });
    expect(bad.status).toBe(401);
    ctx.advance(30_000);
    const step2 = await tab.call('login', {
      email: 'sam@bloom.example',
      password: PW,
      code: code(secret),
    });
    expect(step2.status).toBe(200);
    expect(step2.body.twoStepSetupNeeded).toBe(false);
    const recovered = await client(base).call('login', {
      email: 'sam@bloom.example',
      password: PW,
      code: on.recoveryCodes[0],
    });
    expect(recovered.status).toBe(200);

    // Required for everyone: Kim can sign in but must set it up before anything else.
    createUser(
      { ...ctx, actor: { kind: 'system', id: null, name: null } },
      {
        email: 'kim@bloom.example',
        name: 'Kim',
        role: 'staff',
        password: PW,
      },
    );
    const kim = client(base);
    await kim.ok('login', { email: 'kim@bloom.example', password: PW });
    expect((await kim.call('setTwoStepRequired', { required: true })).status).toBe(403);
    expect(await tab.ok('setTwoStepRequired', { required: true })).toBe(true);
    const me = await kim.ok<{ twoStepSetupNeeded: boolean }>('me');
    expect(me.twoStepSetupNeeded).toBe(true);
    const blocked = await kim.call('contacts');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error?.message).toContain('two-step sign-in');
    const kimKey = await kim.ok<{ secret: string }>('startTwoStep');
    await kim.ok('confirmTwoStep', { code: code(kimKey.secret) });
    expect((await kim.call('contacts')).status).toBe(200);

    // Kim lost the phone: the owner resets it, and it is logged.
    const users = await tab.ok<User[]>('users');
    const kimId = users.find((u) => u.email === 'kim@bloom.example')?.id ?? '';
    expect((await kim.call('resetTwoStep', { id: kimId })).status).toBe(403);
    expect(await tab.ok('resetTwoStep', { id: kimId })).toMatchObject({ twoStepOn: false });
    expect(listAudit(ctx, { action: 'user.two_step_reset' }).items).toHaveLength(1);
    expect((await kim.call('contacts')).status).toBe(403);
    expect((await tab.call('turnOffTwoStep', { password: 'wrong one' })).status).toBe(400);
    expect(await tab.ok('turnOffTwoStep', { password: PW })).toMatchObject({ on: false });
  });

  it('refuses requests another website could make', async () => {
    const { base, sam } = await signedIn();
    const noHeader = await fetch(`${base}/api/me`, { method: 'POST', body: '{}' });
    expect(noHeader.status).toBe(403);
    expect(await noHeader.json()).toEqual({
      error: { code: 'HTTP_ERROR', message: 'Missing X-SAM-Request header' },
    });
    expect((await sam.call('me', {}, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await sam.call('me', {}, { Origin: 'not a url' })).status).toBe(403);
    expect((await sam.call('me', {}, { Origin: base })).status).toBe(200);
    const get = await fetch(`${base}/api/me`);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    const bad = await fetch(`${base}/api/me`, {
      method: 'POST',
      headers: { 'X-SAM-Request': '1' },
      body: '[1]',
    });
    expect(bad.status).toBe(400);
    expect((await sam.call('noSuchThing')).status).toBe(404);
    expect((await sam.call('constructor')).status).toBe(404);
    expect((await fetch(`${base}/api/a-b`, { method: 'POST' })).status).toBe(404);
  });

  it('refuses a web page that reaches SAM through DNS rebinding', async () => {
    const ctx = makeCtx();
    const base = await start(ctx);
    const { port } = new URL(base);
    // After rebinding, the browser sends the attacker's name as both Host and Origin.
    const asSite = (host: string, op: string, body: object) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: `/api/${op}`,
            headers: {
              Host: host,
              Origin: `http://${host}`,
              'X-SAM-Request': '1',
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(data),
            },
          },
          (res) => {
            let text = '';
            res.on('data', (c: Buffer) => {
              text += c.toString();
            });
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, text });
            });
          },
        );
        req.on('error', reject);
        req.end(data);
      });
    const owner = { email: 'evil@attacker.example', name: 'Evil', password: PW };
    const takeover = await asSite(`attacker.example:${port}`, 'setup', owner);
    expect(takeover.status).toBe(403);
    expect((await asSite(`attacker.example:${port}`, 'needsSetup', {})).status).toBe(403);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    // SAM's own names still work.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      expect((await asSite(host, 'needsSetup', {})).status).toBe(200);
    }
  });
});

describe('the app API: roles and the activity log', () => {
  it('lets each role do only its own work, and logs every change without secrets', async () => {
    const { ctx, base, sam } = await signedIn();
    await sam.ok('createUser', {
      user: { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: PW },
    });
    await sam.ok('createUser', {
      user: { email: 'vi@bloom.example', name: 'Vi', role: 'viewer', password: PW },
    });
    const kim = client(base);
    await kim.ok('login', { email: 'kim@bloom.example', password: PW });
    const vi = client(base);
    await vi.ok('login', { email: 'vi@bloom.example', password: PW });

    // A viewer can look but not change anything.
    expect((await vi.ok<{ items: unknown[] }>('contacts')).items.length).toBeGreaterThan(0);
    const denied = await vi.call('createTask', { task: { title: 'Nope' } });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.message).toBe('Vi (viewer) is not allowed to do that');
    // Staff can do day-to-day work but not automations or team changes.
    await kim.ok('createTask', { task: { title: 'Order ribbon' } });
    expect((await kim.call('createWorkflow', { name: 'x', definition: {} })).status).toBe(403);
    expect((await kim.call('users')).status).toBe(403);
    expect((await kim.call('settings')).status).toBe(403);
    expect(listTasks(ctx, { status: 'open' }).items.some((t) => t.title === 'Order ribbon')).toBe(
      true,
    );

    // Everyone can change their own password; the log never shows it.
    await kim.ok('changePassword', { currentPassword: PW, newPassword: 'a brand new phrase' });
    const log = listAudit(ctx, { action: 'app.*' }).items;
    const entry = log.find((e) => e.action === 'app.changePassword');
    expect(entry?.actorName).toBe('Kim');
    expect(JSON.stringify(entry)).not.toContain('a brand new phrase');
    expect(JSON.stringify(entry)).toContain('[hidden]');
    expect(log.find((e) => e.action === 'app.createTask')).toMatchObject({ actorName: 'Kim' });
    // Reads are not logged.
    expect(log.some((e) => e.action === 'app.contacts')).toBe(false);
    // The owner sees the log; staff do not.
    const activity = await sam.ok<{ items: { action: string }[] }>('activity', {
      action: 'app.*',
    });
    expect(activity.items.map((e) => e.action)).toContain('app.createTask');

    // A disabled person is signed out at once.
    const users = await sam.ok<{ id: string; email: string }[]>('users');
    const kimId = users.find((u) => u.email === 'kim@bloom.example')?.id;
    await sam.ok('disableUser', { id: kimId, disabled: true });
    expect((await kim.call('me')).status).toBe(401);
  });
});

describe('the app API: the screens’ operations', () => {
  it('runs every area of SAM end to end', async () => {
    const { ctx, ids, sam } = await signedIn();
    // Contacts.
    const created = await sam.ok<{ id: string }>('createContact', {
      contact: { email: 'cara@mail.example', firstName: 'Cara' },
    });
    await sam.ok('updateContact', { id: created.id, patch: { lastName: 'Ng' } });
    await sam.ok('addNote', { note: { contactId: created.id, body: 'Likes tulips' } });
    const card = await sam.ok<{ contact: { lastName: string }; notes: unknown[] }>('contact', {
      id: created.id,
    });
    expect(card.contact.lastName).toBe('Ng');
    expect(card.notes).toHaveLength(1);
    expect((await sam.ok<{ items: unknown[] }>('timeline', { id: created.id })).items.length).toBe(
      3,
    );
    await sam.ok('archiveContact', { id: created.id, archived: true });
    expect((await sam.call('archiveContact', { id: created.id })).status).toBe(400);
    expect((await sam.call('contact', {})).body.error?.message).toBe('"id" is needed');

    // Tasks.
    const task = await sam.ok<{ id: string }>('createTask', { task: { title: 'Call Ann' } });
    expect(
      (await sam.ok<{ status: string }>('setTaskDone', { id: task.id, done: true })).status,
    ).toBe('done');
    expect((await sam.ok<{ items: unknown[] }>('tasks', { status: 'done' })).items).toHaveLength(1);

    // Deals.
    const [pipeline] = await sam.ok<{ id: string; stages: { id: string }[] }[]>('pipelines');
    const deal = await sam.ok<{ id: string }>('createDeal', {
      deal: { name: 'Wedding', contactId: ids.ann, amount: 1200 },
    });
    await sam.ok('updateDeal', { id: deal.id, patch: { name: 'Big wedding' } });
    await sam.ok('moveDeal', { id: deal.id, stageId: pipeline?.stages[1]?.id });
    expect((await sam.ok<{ name: string }>('deal', { id: deal.id })).name).toBe('Big wedding');
    expect((await sam.ok<{ items: unknown[] }>('deals')).items.length).toBeGreaterThan(0);

    // Support.
    const ticket = await sam.ok<{ id: string }>('createTicket', {
      ticket: { subject: 'Wilted roses', contactId: ids.ann },
    });
    await sam.ok('replyToTicket', {
      id: ticket.id,
      reply: { body: 'Sorry! New ones are on the way.', internal: true, status: 'pending' },
    });
    expect((await sam.call('replyToTicket', { id: ticket.id, reply: {} })).status).toBe(400);
    await sam.ok('updateTicket', { id: ticket.id, patch: { priority: 'high' } });
    const shown = await sam.ok<{ ticket: { status: string }; messages: unknown[] }>('ticket', {
      id: ticket.id,
    });
    expect(shown.ticket.status).toBe('pending');
    expect(shown.messages).toHaveLength(1);
    expect((await sam.ok<{ items: unknown[] }>('tickets')).items.length).toBeGreaterThan(0);

    // Money.
    const open = listInvoices(ctx, { status: 'open' })[0];
    expect(open).toBeDefined();
    expect(await sam.ok<unknown[]>('invoices', { status: 'open' })).not.toHaveLength(0);
    expect((await sam.call('invoices', { status: 'lost' })).status).toBe(400);
    await sam.ok('recordPayment', {
      id: open?.id,
      payment: { amount: 1, method: 'cash' },
    });
    expect(
      (await sam.ok<{ payments: unknown[] }>('invoice', { id: open?.id })).payments,
    ).toHaveLength(1);
    expect(Array.isArray(await sam.ok('receivables'))).toBe(true);
    expect(Array.isArray(await sam.ok('quotes', {}))).toBe(true);

    // Insights.
    expect(await sam.ok('overview', { period: 'this_month' })).toHaveProperty('kpis');
    const report = await sam.ok<{ id: string }>('saveReport', {
      name: 'Leads by source',
      definition: { object: 'contacts', groupBy: 'source' },
    });
    expect(
      await sam.ok('report', { definition: { object: 'deals', groupBy: 'stage' } }),
    ).toHaveProperty('rows');
    expect(await sam.ok('reportFields')).toHaveProperty('contacts');
    expect(await sam.ok<unknown[]>('reports')).toHaveLength(1);
    const board = await sam.ok<{ id: string }>('createDashboard', {
      dashboard: { name: 'Home', reportIds: [report.id] },
    });
    await sam.ok('updateDashboard', { id: board.id, patch: { name: 'Front page' } });
    expect(await sam.ok('dashboard', { id: board.id })).toHaveProperty('reports');
    expect(await sam.ok<unknown[]>('dashboards')).toHaveLength(1);
    await sam.ok('deleteDashboard', { id: board.id });
    await sam.ok('deleteReport', { id: report.id });
    expect(await sam.ok('forecast', { months: 3 })).toHaveProperty('months');
    expect(await sam.ok('attribution', {})).toHaveProperty('model');
    const rule = await sam.ok<{ id: string }>('createScoreRule', {
      rule: { name: 'Clicked', eventType: 'email.clicked', points: 5 },
    });
    expect(await sam.ok<unknown[]>('scoreRules')).toHaveLength(1);
    await sam.ok('rescore');
    expect(Array.isArray(await sam.ok('hotLeads', { limit: 5 }))).toBe(true);
    expect((await sam.call('hotLeads', { limit: 'lots' })).status).toBe(400);
    await sam.ok('deleteScoreRule', { id: rule.id });

    // Custom records.
    await sam.ok('defineObject', {
      object: {
        key: 'pet',
        label: 'Pet',
        fields: [{ key: 'species', label: 'Species', type: 'text' }],
      },
    });
    await sam.ok('addObjectField', {
      object: 'pet',
      field: { key: 'age', label: 'Age', type: 'number' },
    });
    const pet = await sam.ok<{ id: string }>('createRecord', {
      object: 'pet',
      record: { name: 'Rex', contactId: ids.ann, values: { species: 'dog' } },
    });
    await sam.ok('updateRecord', { id: pet.id, patch: { values: { age: 3 } } });
    expect(
      (await sam.ok<{ items: unknown[] }>('records', { object: 'pet', filter: { search: 'Rex' } }))
        .items,
    ).toHaveLength(1);
    expect((await sam.call('records', { object: 'pet', filter: { bogus: 1 } })).status).toBe(400);
    expect(await sam.ok<unknown[]>('objects')).toHaveLength(1);

    // Automations.
    const definition = {
      trigger: { type: 'manual' },
      entry: 'a',
      nodes: [
        { id: 'a', type: 'action', action: 'create_task', params: { title: 'Call' }, next: null },
      ],
    };
    expect(await sam.ok<{ name: string }[]>('actions')).toContainEqual(
      expect.objectContaining({ name: 'create_task' }),
    );
    const wf = await sam.ok<{ id: string }>('createWorkflow', { name: 'Follow up', definition });
    await sam.ok('updateWorkflow', { id: wf.id, name: 'Follow up soon' });
    await sam.ok('updateWorkflow', { id: wf.id, definition });
    expect(await sam.ok('previewWorkflow', { definition, contactId: ids.ann })).toBeDefined();
    await sam.ok('setWorkflowStatus', { id: wf.id, status: 'active' });
    expect(await sam.ok<unknown[]>('workflows', { status: 'active' })).toHaveLength(1);
    expect((await sam.call('workflows', { status: 'gone' })).status).toBe(400);
    expect(await sam.ok('workflow', { id: wf.id })).toHaveProperty('enrollments');
    expect(
      await sam.ok('recipeToWorkflow', {
        recipe: {
          name: 'Welcome',
          startWhen: 'contact.created',
          steps: [{ do: 'create_task', with: { title: 'Welcome' } }],
        },
      }),
    ).toHaveProperty('nodes');
    expect(Array.isArray(await sam.ok('approvals'))).toBe(true);
    expect(Array.isArray(await sam.ok('templates'))).toBe(true);
    expect(await sam.ok<string[]>('events')).toContain('form.submitted');
    expect(
      await sam.ok('workflowNeeds', {
        definition: { nodes: [{ action: 'create_task' }, { type: 'wait' }, null] },
      }),
    ).toEqual([]);
    expect(await sam.ok('workflowNeeds', { definition: { nodes: 'x' } })).toEqual([]);
    expect(await sam.ok('enroll', { workflowId: wf.id, contactId: ids.ann })).toMatchObject({
      status: 'active',
    });
    const runs = await sam.ok<{ id: string; status: string }[]>('contactRuns', {
      contactId: ids.ann,
    });
    expect(runs[0]?.status).toBe('active');
    expect(await sam.ok('stopRun', { id: runs[0]?.id })).toMatchObject({ status: 'exited' });
    const ran = await sam.ok<{ enrollment: { status: string }; steps: { outcome: string }[] }>(
      'runWorkflow',
      { workflowId: wf.id, contactId: ids.bo },
    );
    expect(ran.enrollment.status).toBe('completed');
    expect(ran.steps.map((s) => s.outcome)).toEqual(['enrolled', 'done', 'completed']);
    expect((await sam.call('runWorkflow', { workflowId: wf.id, contactId: ids.bo })).status).toBe(
      409,
    );
    expect(Array.isArray(await sam.ok('readyMade'))).toBe(true);
    expect(await sam.ok('notifications', { limit: 5 })).toHaveProperty('newCount');
    expect(await sam.ok('notifications')).toHaveProperty('items');
    const post = await sam.ok<{ id: string }>('createSocialPost', {
      post: { channel: 'facebook', text: 'Hello', plannedFor: new Date().toISOString() },
    });
    await sam.ok('updateSocialPost', { id: post.id, patch: { text: 'Hello all' } });
    expect(await sam.ok('socialPost', { id: post.id })).toMatchObject({ text: 'Hello all' });
    await sam.ok('markPosted', { id: post.id });
    const now = Date.now();
    expect(
      await sam.ok<unknown[]>('marketingCalendar', {
        from: new Date(now - 86_400_000).toISOString(),
        to: new Date(now + 86_400_000).toISOString(),
      }),
    ).toContainEqual(expect.objectContaining({ kind: 'post', done: true }));
    await sam.ok('deleteSocialPost', { id: post.id });
    await sam.ok('logActivity', {
      log: { contactId: ids.ann, kind: 'call', outcome: 'connected' },
    });
    expect(await sam.ok('activityCounts', { days: 1 })).toEqual([
      { by: 'Sam', calls: 1, connected: 1, meetings: 0 },
    ]);
    const tl = await sam.ok<{ id: string; link: string }>('createTrackingLink', {
      link: { url: 'https://bloom.example', source: 'fb', medium: 'social', campaign: 'x' },
    });
    expect(tl.link).toContain('utm_source=fb');
    expect(await sam.ok<unknown[]>('trackingLinks')).toHaveLength(1);
    await sam.ok('deleteTrackingLink', { id: tl.id });
    await sam.ok('seenNotifications');
    expect(await sam.ok('notifications')).toMatchObject({ newCount: 0 });
    await sam.ok('setWorkflowStatus', { id: wf.id, status: 'paused' });
    await sam.ok('deleteWorkflow', { id: wf.id });

    // Settings.
    const settings = await sam.ok('settings');
    await sam.ok('saveSettings', { settings: { ...settings, businessName: 'Bloom & Co' } });
    expect((await sam.ok<{ businessName: string }>('settings')).businessName).toBe('Bloom & Co');
  });

  it('gets the local AI ready when a chat opens', async () => {
    const noAi = await signedIn();
    expect(await noAi.sam.ok('aiWarm')).toEqual({ warming: false });
    server?.close();
    const seen: { system: string; maxTokens: number | undefined; tools: number }[] = [];
    const model: ChatModel = {
      name: 'test',
      chat: (messages, options) => {
        seen.push({
          system: messages[0]?.content ?? '',
          maxTokens: options?.maxTokens,
          tools: options?.tools?.length ?? 0,
        });
        return Promise.reject(new Error('not set up'));
      },
    };
    const { sam } = await signedIn({ model });
    expect(await sam.ok('aiWarm')).toEqual({ warming: true });
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    expect(seen[0]).toMatchObject({ maxTokens: 1 });
    expect(seen[0]?.system).toContain('Systems and Management AI');
    expect(seen[0]?.tools).toBeGreaterThan(10);
  });

  it('asks the local AI, and makes its changes only when told to', async () => {
    const noAi = await signedIn();
    const none = await noAi.sam.call('ask', { request: 'Who is Ann?' });
    expect(none.status).toBe(409);
    expect(none.body.error?.message).toBe('The local AI is not set up yet');
    server?.close();

    const model = scripted(
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'create_task', arguments: { title: 'Buy vases' } }],
      },
      { content: 'Hi Ann, sorry about the roses.', toolCalls: [] },
    );
    const { ctx, sam } = await signedIn({ model });
    const answer = await sam.ok<{ reply: string; changes: { tool: string; args: unknown }[] }>(
      'ask',
      { request: 'Remind me to buy vases', history: [{ role: 'user', content: 'hi' }] },
    );
    expect(answer.reply).toContain('Create task “Buy vases”');
    expect(answer.changes).toHaveLength(1);
    expect(listTasks(ctx, { status: 'open' }).items.some((t) => t.title === 'Buy vases')).toBe(
      false,
    );
    expect((await sam.call('ask', { request: '' })).status).toBe(400);
    expect((await sam.call('applyChanges', { changes: [] })).status).toBe(400);

    const applied = await sam.ok<{ summary: string }[]>('applyChanges', {
      changes: answer.changes.map((c) => ({ tool: c.tool, args: c.args })),
    });
    expect(applied).toHaveLength(1);
    expect(listTasks(ctx, { status: 'open' }).items.some((t) => t.title === 'Buy vases')).toBe(
      true,
    );

    const email = await sam.ok<{ subject: string; body: string }>('draftEmail', {
      input: { about: 'sorry about the roses' },
    });
    expect(email.body).toContain('sorry');
    expect((await sam.call('draftEmail', { input: {} })).status).toBe(400);
    expect(
      await sam.ok<{ text: string }>('draftSocialPost', { about: 'tulips', channel: 'x' }),
    ).toHaveProperty('text');
    expect(
      (await sam.ok<{ items: unknown[] }>('pendingChanges', { status: 'waiting' })).items,
    ).toEqual([]);
  });

  it('keeps automations from the AI for people who may build them', async () => {
    const { base, sam } = await signedIn({ model: scripted() });
    await sam.ok('createUser', {
      user: { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: PW },
    });
    const kim = client(base);
    await kim.ok('login', { email: 'kim@bloom.example', password: PW });
    const r = await kim.call('applyChanges', {
      changes: [{ tool: 'draft_workflow', args: { startWhen: 'contact.created' } }],
    });
    expect(r.status).toBe(403);
    expect(r.body.error?.message).toBe('Kim (staff) may not create automations');
  });

  it('drafts replies and summaries, and decides waiting changes', async () => {
    const model = scripted(
      { content: 'Sorry about the roses, Ann. New ones are on the way.', toolCalls: [] },
      { content: 'Ann is a lead who likes white roses.', toolCalls: [] },
    );
    const { ctx, ids, sam } = await signedIn({ model });
    const ticket = await sam.ok<{ id: string }>('createTicket', {
      ticket: { subject: 'Wilted roses', contactId: ids.ann },
    });
    expect(await sam.ok('draftTicketReply', { id: ticket.id })).toMatchObject({
      draft: expect.stringContaining('roses') as unknown,
    });
    expect(await sam.ok('summarizeContact', { id: ids.ann })).toContain('white roses');
    expect((await sam.call('draftChatReply', { id: 'nope' })).status).toBe(404);
    expect(
      (await sam.call('decideApproval', { enrollmentId: 'nope', approved: true })).status,
    ).toBe(404);

    // A change Claude asked for over MCP waits here until someone decides.
    const me = await sam.ok<{ user: User }>('me');
    const change = queueChange(
      { ...ctx, actor: { kind: 'mcp', id: me.user.id, name: 'Claude' } },
      builtInActions(),
      { tool: 'create_task', args: { title: 'Wrap gifts' }, requestedBy: 'Claude', user: me.user },
    );
    expect((await sam.ok<{ items: { id: string }[] }>('pendingChanges')).items[0]?.id).toBe(
      change.id,
    );
    expect(await sam.ok('decideChange', { id: change.id, approve: true })).toMatchObject({
      status: 'applied',
    });
    expect(listTasks(ctx, { status: 'open' }).items.some((t) => t.title === 'Wrap gifts')).toBe(
      true,
    );

    // Team changes.
    const kim = await sam.ok<{ id: string }>('createUser', {
      user: { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: PW },
    });
    expect(await sam.ok('updateUser', { id: kim.id, patch: { role: 'admin' } })).toMatchObject({
      role: 'admin',
    });
    expect((await sam.call('updateUser', { id: kim.id, patch: 'admin' })).body.error?.message).toBe(
      '"patch" must be an object',
    );
  });

  it('refuses bodies over 1 MB', async () => {
    const { sam } = await signedIn();
    const big = await sam.call('createTask', { task: { title: 'x'.repeat(1_100_000) } });
    expect(big.status).toBe(413);
  });
});

it('answers odd input with words, never with a crash', async () => {
  const base = await start(makeCtx());
  const { call } = client(base);
  await call('setup', { email: 'owner@shop.test', name: 'Owner', password: PW });
  const odd: [string, Record<string, unknown>, number][] = [
    ['createCompany', { company: { name: '\0' } }, 400],
    ['createCompany', { company: { name: 'A\0B' } }, 200],
    ['eventDetails', { eventType: 'constructor' }, 200],
    ['shifts', { week: 'x' }, 400],
    ['copyLastWeek', { week: '2026-99-99' }, 400],
    ['products', { search: 'x'.repeat(70_000) }, 200],
    ['branchOf', { kind: 'constructor', id: 'x' }, 400],
    ['recipeToWorkflow', {}, 400],
    ['notifications', { limit: 1.5 }, 200],
    ['takeOverText', { id: 'x' }, 404],
  ];
  const said = await Promise.all(odd.map(([op, args]) => call(op, args)));
  expect(said.map((r, i) => [odd[i]?.[0], r.status])).toEqual(odd.map(([op, , n]) => [op, n]));
  expect(said[1]?.body.result).toMatchObject({ name: 'AB' });
});

it('reads every list and page of a business with sample data without a crash', async () => {
  const ctx = makeCtx();
  const { call } = client(await start(ctx, { fetch: () => Promise.reject(new Error('offline')) }));
  await call('setup', { email: 'owner@shop.test', name: 'Owner', password: PW });
  addSampleData(ctx);
  const first = (table: string) =>
    ctx.db.prepare(`SELECT id FROM ${table} LIMIT 1`).pluck().get() as string | undefined;
  const ids = ['contacts', 'companies', 'deals', 'invoices', 'quotes', 'tickets', 'field_jobs']
    .map(first)
    .filter((id) => id !== undefined);
  const crashed: string[] = [];
  for (const [op, { reads }] of Object.entries(OPERATIONS)) {
    if (reads !== true) continue;
    for (const args of [{}, ...ids.map((id) => ({ id, contactId: id, kind: 'contact' }))]) {
      const { status } = await call(op, args);
      if (status >= 500) crashed.push(`${op} ${JSON.stringify(args)}`);
    }
  }
  expect(crashed).toEqual([]);
}, 60_000);

it('sells packs and gift cards, and keeps places apart, the way the screens ask for it', async () => {
  const ctx = makeCtx();
  const { ok, call } = client(
    await start(ctx, { fetch: () => Promise.reject(new Error('offline')) }),
  );
  await call('setup', { email: 'owner@shop.test', name: 'Owner', password: PW });
  await ok('saveSettings', {
    settings: {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Main St',
    },
  });
  const ann = await ok<{ id: string }>('createContact', { contact: { firstName: 'Ann' } });
  const pack = await ok<{ id: string }>('saveOffer', {
    offer: { kind: 'pack', name: '3 cuts', price: 90, visits: 3, validDays: 60 },
  });
  const sale = await ok<{ saleId: string }>('sellOffer', {
    sale: { offerId: pack.id, contactId: ann.id, paidBy: 'cash' },
  });
  expect(await ok('changeVisits', { id: sale.saleId, back: false })).toMatchObject({ left: 2 });
  expect(await ok('changeVisits', { id: sale.saleId, back: true })).toMatchObject({ left: 3 });
  expect(await ok('prepaid', { contactId: ann.id })).toHaveLength(1);
  expect((await call('changeMembership', { id: sale.saleId, what: 'eat' })).status).toBe(400);
  expect(await ok('offers')).toMatchObject({ offers: [{ name: '3 cuts', address: null }] });

  const card = await ok<{ id: string; code: string }>('createGiftCard', {
    card: { amount: 50, contactId: ann.id },
  });
  const invoice = await ok<{ id: string }>('createInvoice', {
    invoice: { contactId: ann.id, lines: [{ name: 'Cut', quantity: 1, unitPrice: 30 }] },
  });
  await ok('issueInvoice', { id: invoice.id });
  expect(await ok('useGiftCard', { invoiceId: invoice.id, code: card.code })).toMatchObject({
    status: 'paid',
  });
  await ok('stopGiftCard', { id: card.id, stopped: true });
  expect(await ok('giftCards')).toMatchObject({ cards: [{ leftCents: 2000 }] });
  await ok('savePayWays', { ways: { bank: true, later: false, laterFrom: 50, tips: [10] } });
  expect(await ok('payWays')).toMatchObject({ ways: { tips: [10] }, stripe: false });

  await ok('saveBranch', { branch: { name: 'North', address: null, phone: '', userIds: [] } });
  const places = await ok<{ branches: { id: string }[]; people: unknown[] }>('branches');
  const branchId = places.branches[0]?.id;
  expect(places.people).toHaveLength(1);
  await ok('setBranch', { kind: 'invoice', id: invoice.id, branchId });
  expect(await ok('branchOf', { kind: 'invoice', id: invoice.id })).toEqual({ branchId });
  await ok('setBranch', { kind: 'invoice', id: invoice.id });
  expect(await ok('branchOf', { kind: 'invoice', id: invoice.id })).toEqual({ branchId: null });
});
