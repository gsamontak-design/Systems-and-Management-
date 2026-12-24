import { expect, it } from 'vitest';
import {
  builtInActions,
  createContact,
  findContactByEmail,
  initWorkspace,
  type FileListen,
  type Listener,
  type RecordFile,
} from '@sam/core';
import { fakeListener, fakeModel, VISIT } from '../../core/test/batch3Calls.helpers.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

interface View {
  listen: FileListen | null;
  step: string | null;
  problem: string | null;
  proposed: number;
}

async function shop(write: Listener['write'], ai = true) {
  const base = fakeListener(VISIT);
  const s = await owner({
    workspace: initWorkspace(tempDir('listen'), { name: 'Bloom' }),
    registry: builtInActions(),
    model: ai ? fakeModel() : null,
    listener: {
      ...base,
      write,
      media: {
        look: () => Promise.resolve({ seconds: 60, sound: true, stills: [] }),
        soundOf: () => Promise.resolve(),
      },
    },
  });
  const ann = createContact(s.ctx, { email: 'ann@x.example' });
  const add = (name: string) =>
    s.ok<RecordFile>('attachFile', {
      recordType: 'contact',
      recordId: ann.id,
      name,
      data: Buffer.from('sound').toString('base64'),
    });
  const done = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const v = await s.ok<View>('fileListen', { id });
      if (v.step === null) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('still busy');
  };
  return { ...s, add, done };
}

it('listens in the background, one file at a time, and can be stopped', async () => {
  let finish: (words: string) => void = () => undefined;
  const s = await shop(
    (_path, _language, signal) =>
      new Promise((resolve, reject) => {
        finish = resolve;
        signal?.addEventListener('abort', () => {
          reject(new Error('killed'));
        });
      }),
  );
  const [a, b] = [await s.add('a.m4a'), await s.add('b.mp4')];
  expect(await s.ok<View>('listenToFile', { id: a.id })).toMatchObject({ step: 'writing' });
  expect(await s.ok<View>('listenToFile', { id: a.id })).toMatchObject({ step: 'writing' });
  const other = await s.call('listenToFile', { id: b.id });
  expect(other.body.error?.message).toContain('another file');
  await s.ok('stopListening', { id: a.id });
  expect(await s.done(a.id)).toMatchObject({ listen: null, problem: 'Stopped.' });

  await s.ok('listenToFile', { id: b.id, language: 'en_GB' });
  await new Promise((r) => setTimeout(r, 50));
  finish(VISIT);
  const got = await s.done(b.id);
  expect(got).toMatchObject({ problem: null, proposed: 1, listen: { transcript: VISIT } });
  // It is read already: asking again proposes nothing twice.
  expect(await s.ok<View>('listenToFile', { id: b.id })).toMatchObject({ step: null });
  await s.ok('deleteFileListen', { id: b.id });
  expect((await s.ok<View>('fileListen', { id: b.id })).listen).toBeNull();

  const reader = await teammate(s.ctx, s.base, 'viewer');
  expect(await reader('fileListen', { id: b.id })).toBe(200);
  expect(await reader('listenToFile', { id: b.id })).toBe(403);
});

it('keeps the text when there is no AI to read it, and hides what went wrong inside', async () => {
  const s = await shop(() => Promise.resolve(VISIT), false);
  const a = await s.add('a.m4a');
  await s.ok('listenToFile', { id: a.id });
  const got = await s.done(a.id);
  expect(got.listen).toMatchObject({ transcript: VISIT, summary: null });
  expect(got.problem).toMatch(/AI/);

  const broken = await shop(() => Promise.reject(new Error('secret path')));
  const b = await broken.add('b.m4a');
  await broken.ok('listenToFile', { id: b.id });
  expect((await broken.done(b.id)).problem).toBe('Something went wrong. Try again.');
});

it('takes a person from Zapier or Make at the address with its key', async () => {
  const s = await owner();
  const hook = await s.ok<{ id: string; easyHeader: string }>('createInboundWebhook', {
    hook: { name: 'Zapier (people)', eventType: 'zapier.received', easy: true },
  });
  const post = (key: string) =>
    fetch(`${s.base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Signature': key },
      body: JSON.stringify({ email: 'zoe@x.example', first_name: 'Zoe', plan: 'Gold' }),
    });
  expect((await post('key wrong')).status).toBe(401);
  expect((await post(hook.easyHeader)).ok).toBe(true);
  expect(findContactByEmail(s.ctx, 'zoe@x.example')?.firstName).toBe('Zoe');
});
