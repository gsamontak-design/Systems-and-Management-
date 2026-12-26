import { describe, expect, it } from 'vitest';
import { createBookingPage, bookSlot, initWorkspace, saveOwnApp, saveSettings } from '@sam/core';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { googleFake, ZOOM, zoomFake } from '../../core/test/fakeCalendars.js';
import {
  GOOGLE_APP,
  json,
  MICROSOFT_APP,
  outsideWorld,
  type Someone,
} from '../../core/test/fakeOutsideWorld.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const sam: Someone = { sub: 'sam-1', email: 'sam@bloom.example' };
interface Start {
  url: string;
  ticket: string;
}

/** SAM's server with the pretend outside world behind it. */
async function app() {
  const clock = { now: () => new Date() };
  const world = outsideWorld(() => clock.now());
  const o = await owner({
    fetch: world.fetch,
    workspace: initWorkspace(tempDir('own'), { name: 'Shop' }),
  });
  clock.now = o.ctx.now;
  await o.ok('saveOwnApp', { provider: 'google', app: GOOGLE_APP });
  /** What the browser does: the provider's page, then back to SAM's own address. */
  const visit = (start: Start, who = sam) => fetch(world.signIn(start.url, who));
  const connect = async (uses: string[]) => {
    const start = await o.ok<Start>('startOwnAccount', { provider: 'google', uses });
    const page = await visit(start);
    const p = await o.ok<{ accountId: string }>('ownAccountProgress', { ticket: start.ticket });
    return { page, start, accountId: p.accountId };
  };
  return { ...o, world, visit, connect };
}

describe('the business’s own Google and Microsoft accounts', () => {
  it('connects through SAM’s own page on this computer, once', async () => {
    const { ok, world, connect, base } = await app();
    const { page, start } = await connect(['mail']);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('go back to SAM');
    expect(new URL(new URL(start.url).searchParams.get('redirect_uri') ?? '').origin).toBe(base);
    const [google] = await ok<{ accounts: { id: string }[] }[]>('ownApps');
    expect(google?.accounts).toMatchObject([{ email: 'sam@bloom.example' }]);
    // A made-up way back.
    const bad = await fetch(`${base}/own-sign-in?state=x&code=%3Cb%3E`);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('not waiting');
    const id = google?.accounts[0]?.id ?? '';
    expect(await ok('disconnectOwnAccount', { id })).toHaveProperty('note');
    expect(world.revoked).toHaveLength(1);
    await ok('removeOwnApp', { provider: 'google' });
  });

  it('is for owners and admins, and signing in with it for owners', async () => {
    const { ctx, base } = await app();
    const staff = await teammate(ctx, base, 'staff');
    const admin = await teammate(ctx, base, 'admin');
    for (const op of ['ownApps', 'saveOwnApp', 'startOwnAccount', 'saveCalendar', 'saveZoom']) {
      expect(await staff(op, { provider: 'google', uses: ['mail'] })).toBe(403);
    }
    for (const op of ['allowOwnSignIn', 'ownSignIns', 'companyGroups', 'compareWithGroup']) {
      expect(await admin(op, { accountId: 'x', groupId: 'y' })).toBe(403);
    }
    for (const op of ['saveOwnApp', 'startOwnAccount', 'saveCalendar', 'saveZoom']) {
      expect(NOT_IN_PRACTICE.has(op)).toBe(true);
    }
  });

  it('signs a person in to SAM', async () => {
    const { ctx, call, ok, visit } = await app();
    // Without a session the answer comes as it is, like the other ways to sign in.
    const plain = async (op: string, args = {}) => (await call(op, args)).body as unknown;
    expect((await call('startOwnLogin', { provider: 'google' })).status).toBe(403);
    expect(await plain('ownLoginWays')).toEqual([]);
    const id = ctx.db.prepare('SELECT id FROM users').pluck().get() as string;
    await ok('allowOwnSignIn', { userId: id, provider: 'google', on: true });
    expect(await ok('ownSignIns')).toMatchObject({ ready: ['google'], allowed: [{ userId: id }] });
    await call('logout');
    expect((await call('me')).status).toBe(401);
    expect(await plain('ownLoginWays')).toEqual(['google']);
    const start = (await plain('startOwnLogin', { provider: 'google' })) as Start;
    expect(await plain('finishOwnLogin', { ticket: start.ticket })).toEqual({ state: 'waiting' });
    await visit(start);
    // The ticket for a sign-in tells the connecting window nothing.
    expect(await plain('finishOwnLogin', { ticket: start.ticket })).toEqual({ state: 'in' });
    expect((await call('me')).status).toBe(200);
  });
});

describe('the calendar, Zoom and files', () => {
  it('connects a calendar, shows what was moved there, and lets go of it', async () => {
    const { ctx, ok, world, connect } = await app();
    const g = googleFake(world);
    const { accountId } = await connect(['calendar']);
    const sign = { kind: 'own', accountId };
    expect(await ok('calendarConnection')).toMatchObject({ connected: false, zoom: false });
    const [c] = await ok<{ id: string }[]>('calendarChoices', { sign });
    await ok('saveCalendar', { sign, calendarId: c?.id, details: 'title' });
    await ok('setCalendarDetails', { details: 'name' });
    const page = createBookingPage(ctx, { title: 'Call', durationMinutes: 30 });
    bookSlot(ctx, {
      page: page.id,
      start: '2026-12-07T10:00:00.000Z',
      name: 'Kim',
      email: 'kim@x.example',
    });
    expect(await ok('checkCalendarNow')).toMatchObject({ problem: null });
    const [id = '', e = {}] = [...g.events][0] ?? [];
    expect(e.summary).toBe('Call: Kim');
    g.events.set(id, { ...e, start: { dateTime: '2026-12-07T15:00:00Z' } });
    await ok('checkCalendarNow');
    const [ask] = await ok<{ id: string }[]>('calendarAsks');
    await ok('decideCalendarAsk', { id: ask?.id, accept: true });
    expect(await ok('bookings', { status: 'confirmed' })).toMatchObject([
      { startsAt: '2026-12-07T15:00:00.000Z' },
    ]);
    expect(await ok('videoChoices')).toEqual({ calendar: 'Google Meet', zoom: false });
    await ok('disconnectCalendar');
  });

  it('connects Zoom and takes who came', async () => {
    const { ok, call, world } = await app();
    zoomFake(world);
    expect(await ok('saveZoom', { keys: ZOOM })).toEqual({ connected: true });
    expect(JSON.stringify(await ok('calendarConnection'))).not.toContain(ZOOM.secret);
    expect((await call('takeZoomAttendance', { id: 'gone' })).status).toBe(404);
    expect(await ok('removeZoom')).toEqual({ connected: false });
  });

  it('finds, links and copies a file', async () => {
    const { ok, world, connect, ids, ctx } = await app();
    const file = {
      id: 'f1',
      name: 'Plan.txt',
      mimeType: 'text/plain',
      webViewLink: 'https://drive.google.com/f1',
    };
    world.handlers.push((url) =>
      !url.pathname.startsWith('/drive/v3/files')
        ? undefined
        : url.searchParams.get('alt') === 'media'
          ? new Response('hello')
          : json(url.pathname.endsWith('/files') ? { files: [file] } : file),
    );
    const { accountId } = await connect(['files']);
    expect(ids).toBeDefined();
    const recordId = ctx.db.prepare('SELECT id FROM contacts LIMIT 1').pluck().get() as string;
    const pick = { accountId, fileId: 'f1', recordType: 'contact', recordId };
    expect(await ok('cloudDrives')).toMatchObject([{ id: accountId }]);
    expect(await ok('searchCloudFiles', { accountId, words: 'plan' })).toHaveLength(1);
    await ok('linkCloudFile', pick);
    const [link] = await ok<{ id: string }[]>('cloudLinks', { recordType: 'contact', recordId });
    expect(link).toMatchObject({ name: 'Plan.txt', canRemove: true });
    await ok('removeCloudLink', { id: link?.id });
    await ok('copyCloudFile', pick);
    expect(await ok('files', { recordType: 'contact', recordId })).toMatchObject([
      { name: 'Plan.txt', sizeBytes: 5 },
    ]);
    expect(await ok('cloudFilesForTeam')).toBe(false);
    expect(await ok('setCloudFilesForTeam', { on: true })).toBe(true);
  });

  it('reads a company group', async () => {
    const { ok, world, connect } = await app();
    world.handlers.push((url) =>
      url.host !== 'admin.googleapis.com'
        ? undefined
        : url.pathname.endsWith('/groups')
          ? json({ groups: [{ id: 'g', name: 'All' }] })
          : json({ members: [{ type: 'USER', email: 'dee@x.example' }] }),
    );
    const { accountId } = await connect(['team']);
    expect(await ok('groupAccounts')).toHaveLength(1);
    expect(await ok('companyGroups', { accountId })).toEqual([{ id: 'g', name: 'All' }]);
    expect(await ok('compareWithGroup', { accountId, groupId: 'g' })).toMatchObject({
      add: [{ email: 'dee@x.example' }],
    });
  });
});

describe('a mailbox that signs in with Google or Microsoft', () => {
  it('sends and reads with a fresh key each time, and never stores one with the mailbox', async () => {
    const ctx = makeCtx();
    const world = outsideWorld(ctx.now);
    saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'sam@bloom.example',
      postalAddress: '1 Main St, Town',
    });
    const smtp: { preset?: string; user: string; auth: { type: string; accessToken?: string } }[] =
      [];
    const read: string[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        fetch: world.fetch,
        makeSmtp: (config: never) => {
          smtp.push(config);
          return {
            send: () => Promise.resolve({ providerMessageId: 'p' }),
            verify: () => Promise.resolve(),
            close: () => undefined,
          };
        },
        checkMailbox: (_c: unknown, config: { auth: { accessToken?: string } }) => {
          read.push(config.auth.accessToken ?? 'none');
          return Promise.resolve({ fetched: 0, saved: 0 });
        },
      } as never,
    });
    const { startOwnFlow, finishOwnFlow, listOwnAccounts, disconnectOwnAccount } =
      await import('@sam/core');
    const start = startOwnFlow(ctx, {
      provider: 'microsoft',
      origin: 'http://127.0.0.1:1',
      uses: ['mail'],
    });
    const q = world.signIn(start.url, sam).searchParams;
    await finishOwnFlow(ctx, { state: q.get('state'), code: q.get('code'), error: null }, world);
    const accountId = listOwnAccounts(ctx)[0]?.id ?? '';
    await bg.connections.saveMailbox(ctx, { accountId, readReplies: true });
    expect(smtp.at(-1)).toMatchObject({ preset: 'microsoft365', user: 'sam@bloom.example' });
    const key = smtp.at(-1)?.auth.accessToken ?? '';
    expect(world.whoHas(key)?.scopes).toContain('https://outlook.office.com/SMTP.Send');
    const kept = ctx.db
      .prepare("SELECT value FROM workspace_meta WHERE key = 'mailbox_account'")
      .pluck()
      .get();
    expect(kept).not.toContain(key);
    await bg.runJob('mailbox');
    expect(read).toEqual([key]);
    // The key has run out: the next time gets a new one.
    ctx.advance(2 * 3_600_000);
    await bg.runJob('mailbox');
    expect(read.at(-1)).not.toBe(key);
    await expect(disconnectOwnAccount(ctx, accountId, world)).rejects.toThrow(/mailbox/);
    // The permission ran out: said in plain words, and the job goes on.
    world.refuseRefresh = 'invalid_grant';
    ctx.advance(2 * 3_600_000);
    await bg.runJob('mailbox');
    expect(listOwnAccounts(ctx)[0]?.problem).toMatch(/sign in again/i);
    bg.stop();
  });
});
