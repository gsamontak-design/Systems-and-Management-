import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createContact, createTemplate, saveSmsAccount } from '@sam/core';
import { startApp, type RunningApp } from '../src/app.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { OPERATIONS } from '../src/api.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

// Whole apps, real folders and slow-on-purpose passphrases: more time on a busy computer.
vi.setConfig({ testTimeout: 30_000 });

const PASSWORD = 'correct horse battery';
const apps: RunningApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.stop()));
});

/** The whole app on a workspace of its own; anything that reaches out is counted. */
async function running(folder = tempDir('start')) {
  const reached: string[] = [];
  const webDir = tempDir('web');
  writeFileSync(join(webDir, 'index.html'), '<p>SAM</p>');
  const app = await startApp({
    workspace: folder,
    port: 0,
    model: null,
    webDir,
    tickMs: 40,
    onError: () => undefined,
    deps: {
      fetch: (url) => {
        reached.push(typeof url === 'string' ? url : 'somewhere');
        return Promise.reject(new Error('no network in tests'));
      },
      makeSmtp: () => ({
        send: (m) => {
          reached.push(`email to ${m.to}`);
          return Promise.resolve({ providerMessageId: 'real' });
        },
        verify: () => Promise.resolve(),
        close: () => undefined,
      }),
      makeSms: () => ({
        send: () => {
          reached.push('text');
          return Promise.resolve({ providerMessageId: 'real' });
        },
      }),
    },
  });
  apps.push(app);
  let cookie = '';
  const call = async (op: string, args: Record<string, unknown> = {}, at = '') => {
    const res = await fetch(`${app.url}${at}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    return { status: res.status, result: body.result as never, error: body.error?.message };
  };
  const practice = (op: string, args: Record<string, unknown> = {}) => call(op, args, '/practice');
  return { app, folder, call, practice, reached };
}

describe('the practice copy', () => {
  it('is a copy to try things in: nothing is sent, connected or changed for real', async () => {
    const { app, folder, call, practice, reached } = await running();
    await call('setup', { email: 'sam@bloom.example', name: 'Sam', password: PASSWORD });
    await call('saveSettings', {
      settings: {
        businessName: 'Bloom',
        fromName: 'Bloom',
        fromEmail: 'hi@bloom.example',
        postalAddress: '1 Market St',
      },
    });
    await call('saveMailbox', {
      mailbox: {
        preset: 'gmail',
        user: 'hi@bloom.example',
        password: 'the real secret',
        readReplies: false,
      },
    });
    saveSmsAccount(app.ctx, {
      provider: 'twilio',
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: 'b'.repeat(32),
      from: '+15005550006',
    });
    app.ctx.db
      .prepare(
        "INSERT INTO workspace_meta (key, value) VALUES ('stripe_account', '{}'), ('app:slack', '{}')",
      )
      .run();
    const ann = createContact(app.ctx, {
      email: 'ann@lee.example',
      firstName: 'Ann',
      phone: '+447700900111',
    });
    await call('attachFile', {
      recordType: 'contact',
      recordId: ann.id,
      name: 'a.txt',
      data: 'aGk=',
    });

    expect((await practice('me')).status).toBe(409);
    expect((await call('practice')).result).toBeNull();
    expect((await call('startPractice')).status).toBe(200);
    expect((await call('startPractice')).error).toContain('already a practice copy');
    expect((await call('practice')).result).toMatchObject({
      startedAt: expect.any(String) as string,
    });

    // The same screens and the same sign-in.
    expect(await (await fetch(`${app.url}/practice/`)).text()).toContain('SAM');
    expect((await fetch(`${app.url}/practice/t/o/x`)).status).toBe(404);
    expect((await practice('me')).status).toBe(200);
    expect((await practice('needsSetup')).status).toBe(200);

    // Changes stay in the copy.
    expect(
      (await practice('updateContact', { id: ann.id, patch: { firstName: 'Changed' } })).status,
    ).toBe(200);
    expect((await call('contact', { id: ann.id })).result).toMatchObject({
      contact: { firstName: 'Ann' },
    });

    // Sending is pretend; connecting is refused; no real key is in it.
    const before = reached.length;
    const sent = await practice('sendText', { contactId: ann.id, text: 'Hi' });
    expect(sent.error).toBeUndefined();
    const copy = join(folder, 'practice');
    const status = (await practice('connections')).result as {
      stripe: { connected: boolean };
      mailbox: { connected: boolean };
    };
    expect(status).toMatchObject({ stripe: { connected: false }, mailbox: { connected: true } });
    expect((await practice('saveMailbox', { mailbox: {} })).error).toContain(
      'Do that in the real SAM',
    );
    expect((await practice('backupNow')).error).toContain('real SAM');
    expect(
      (await practice('fetchExchangeRates', { extra: ['EUR'], currencies: ['EUR'] })).status,
    ).not.toBe(200);
    expect(reached).toHaveLength(before);
    expect(readdirSync(join(copy, 'files'))).toHaveLength(1);

    // Its automations run, on the copy, with the pretend sender.
    const inner = app.practice.open();
    if (inner === null) throw new Error('no practice copy');
    const template = createTemplate(inner.ctx, {
      name: 'Hi',
      subject: 'Hi',
      body: 'Hello',
      kind: 'transactional',
    });
    expect(
      (await practice('sendEmail', { contactId: ann.id, templateId: template.id })).result,
    ).toMatchObject({ status: 'sent' });
    expect(reached).toHaveLength(before);
    const meta = JSON.stringify(inner.ctx.db.prepare('SELECT * FROM workspace_meta').all());
    expect(meta).not.toContain('real secret');
    expect(meta).not.toContain('app:slack');
    await expect(inner.app.dns?.resolveMx('x.example')).rejects.toThrow('never connects');
    await new Promise((r) => setTimeout(r, 120));

    // Signing out there signs out everywhere, and the copy is easy to throw away.
    expect((await call('endPractice')).status).toBe(200);
    expect(existsSync(copy)).toBe(false);
    expect((await call('contact', { id: ann.id })).status).toBe(200);
    expect((await call('endPractice')).status).toBe(200);
  });

  it('stays for the next time SAM opens, and never leaves half a copy', async () => {
    const first = await running();
    await first.call('setup', { email: 'sam@bloom.example', name: 'Sam', password: PASSWORD });
    await first.call('startPractice');
    await apps.pop()?.stop();
    const again = await running(first.folder);
    await again.call('login', { email: 'sam@bloom.example', password: PASSWORD });
    expect((await again.practice('me')).status).toBe(200);
    await again.call('endPractice');
    again.app.ctx.db.exec('ALTER TABLE api_keys RENAME TO gone_keys');
    expect((await again.call('startPractice')).status).not.toBe(200);
    expect(existsSync(join(first.folder, 'practice'))).toBe(false);
  });

  it('only blocks operations that exist', () => {
    for (const name of NOT_IN_PRACTICE) expect(Object.keys(OPERATIONS), name).toContain(name);
  });

  it('needs the running app', async () => {
    const { call } = await owner();
    expect((await call('startPractice')).body.error?.message).toContain('running SAM app');
    expect((await call('practice')).body.result).toBeNull();
  });
});

describe('first steps, what to do next and sample data', () => {
  it('guides, fills and empties SAM', async () => {
    const { ok } = await owner();
    expect(await ok('firstSteps')).toMatchObject({ finished: false });
    expect(await ok('skipFirstStep', { step: 'all' })).toMatchObject({ finished: true });
    expect(await ok('sampleData')).toEqual({ records: 0, canAdd: true });
    await ok('addSampleData');
    const list = await ok<{ key: string; title: string }[]>('nextActions');
    expect(list.map((a) => a.title)).toContain('Ask Tom Reyes (sample) for £250.00');
    const key = list[0]?.key ?? '';
    await ok('setAsideAction', { key });
    await ok('setAsideAction', { key: list[1]?.key, days: 1 });
    expect(await ok<unknown[]>('nextActions')).toHaveLength(list.length - 2);
    expect(await ok('removeSampleData')).toMatchObject({ records: 0 });
  });

  it('keeps each to the people it is for', async () => {
    const { ctx, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const admin = await teammate(ctx, base, 'admin');
    expect(await staff('nextActions')).toBe(200);
    for (const op of ['firstSteps', 'addSampleData', 'removeSampleData', 'awayBackup'])
      expect(await staff(op), op).toBe(403);
    for (const op of [
      'retention',
      'saveRetention',
      'previewRetention',
      'saveAwayBackup',
      'copyAwayNow',
      'awayCopies',
      'bringBackCopy',
      'awayPlaces',
      'startPractice',
      'endPractice',
    ]) {
      expect(await admin(op), op).toBe(403);
    }
  });
});

describe('files, proof, safe copies and old data', () => {
  it('reads a PDF and shows where claims come from', async () => {
    const { ok, call } = await owner({
      readPdf: () => Promise.resolve({ pages: 1, text: ['Parking is free behind the shop.'] }),
    });
    const data = Buffer.from('%PDF-1.4').toString('base64');
    expect(
      await ok('addKnowledgeDocument', { name: 'Visit.pdf', data, audience: 'team' }),
    ).toMatchObject({ name: 'Visit.pdf' });
    expect(
      await ok('proof', { text: 'Parking is free. We refund any order within 30 days.' }),
    ).toMatchObject([
      { sources: [{ label: 'File “Visit.pdf”' }] },
      { sources: [{ label: 'Help article “How do I get a refund?”' }] },
    ]);
    expect(
      await ok('proof', {
        tool: 'create_quote',
        args: { contact: 'bo@chen.example', item: 'Vase', price: 9 },
      }),
    ).toHaveLength(3);
    // Without the running app there is no folder to put the file in for a moment.
    const bare = await owner();
    expect(
      (await bare.call('addKnowledgeDocument', { name: 'Visit.pdf', data, audience: 'team' }))
        .status,
    ).not.toBe(200);
    expect((await call('proof', {})).status).toBe(400);
  });

  it('saves, checks and brings back a safe copy, and never logs the passphrase', async () => {
    const { call, app } = await running();
    await call('setup', { email: 'sam@bloom.example', name: 'Sam', password: PASSWORD });
    const folder = tempDir('drive');
    expect((await call('awayBackup')).result).toBeNull();
    expect((await call('awayPlaces')).status).toBe(200);
    expect(
      (
        await call('saveAwayBackup', {
          copy: { folder, every: 'day', passphrase: 'open sesame 1' },
        })
      ).status,
    ).toBe(200);
    expect((await call('copyAwayNow')).result).toMatchObject({ old: false, locked: true });
    const [copy] = (await call('awayCopies', { folder })).result as { name: string }[];
    expect(
      (await call('bringBackCopy', { folder, name: copy?.name, passphrase: 'nope nope' })).status,
    ).toBe(400);
    expect(
      (await call('bringBackCopy', { folder, name: copy?.name, passphrase: 'open sesame 1' }))
        .status,
    ).toBe(200);
    expect(JSON.stringify(app.ctx.db.prepare('SELECT * FROM audit_log').all())).not.toMatch(
      /sesame|nope nope/,
    );
    expect((await call('saveAwayBackup', { copy: null })).result).toBeNull();
    const rules = {
      visits: 12,
      emails: null,
      runs: null,
      chats: null,
      tickets: null,
      people: null,
    };
    expect((await call('previewRetention', { rules })).result).toMatchObject({ visits: 0 });
    expect((await call('saveRetention', { rules })).result).toMatchObject({ rules });
    expect((await call('retention')).result).toMatchObject({ rules });
    await app.background.runJob('backup');
    expect((await call('connections')).result).toMatchObject({});
  });
});
