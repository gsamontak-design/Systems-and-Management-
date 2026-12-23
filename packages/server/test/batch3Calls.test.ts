import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  ensureDefaultPipeline,
  initWorkspace,
  recordEvent,
  setUserAccess,
  type CallNote,
  type SuggestedChange,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';
import { fakeListener, fakeModel, VISIT } from '../../core/test/batch3Calls.helpers.js';
import { owner, teammate } from './kit.js';

const sound = { name: 'visit.m4a', data: Buffer.from('sound').toString('base64') };
interface View {
  note: CallNote;
  step: string | null;
  problem: string | null;
  suggestions: SuggestedChange[];
}

const shop = (more: Parameters<typeof owner>[0] = {}) =>
  owner({
    workspace: initWorkspace(tempDir('calls'), { name: 'Bloom' }),
    registry: builtInActions(),
    model: fakeModel(),
    listener: fakeListener(VISIT),
    ...more,
  });
type Shop = Awaited<ReturnType<typeof shop>>;
const done = async (s: Shop, id: string) => {
  for (let i = 0; i < 100; i++) {
    const v = await s.ok<View>('callNote', { id });
    if (v.step === null) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('still busy');
};

describe('167, 40 and 172 over the app API', () => {
  it('takes a recording to approved changes', async () => {
    const s = await shop();
    expect(await s.ok('speechStatus')).toMatchObject({ ready: true });
    expect(await s.ok('getSpeechLanguage', { language: 'de_DE' })).toMatchObject({ ready: true });
    const { id } = await s.ok<CallNote>('addCallNote', {
      note: { kind: 'visit', sound, keepSound: true },
    });
    const file = await s.raw('callSound', { id });
    expect(file.headers.get('content-disposition')).toContain('visit.m4a');
    expect(await file.text()).toBe('sound');
    expect((await s.ok<View>('readCallNote', { id, language: 'en_GB' })).step).toBe('writing');
    const v = await done(s, id);
    expect(v).toMatchObject({ problem: null, note: { transcript: VISIT } });
    expect(v.suggestions).toHaveLength(3);
    // They are in Approvals too, with the sentence.
    const { items } = await s.ok<{ items: { id: string; sentence?: string }[] }>('pendingChanges', {
      status: 'waiting',
    });
    expect(items.find((i) => i.id === v.suggestions[0]?.id)?.sentence).toContain('Priya');
    for (const change of v.suggestions)
      await s.ok('decideChange', { id: change.id, approve: true });
    expect((await s.ok<View>('callNote', { id })).suggestions.map((x) => x.status)).toEqual([
      'applied',
      'applied',
      'applied',
    ]);
    await s.ok('deleteCallSound', { id });
    await s.ok('updateCallNote', { id, patch: { title: 'Priya' } });
    expect(await s.ok<CallNote[]>('callNotes', { about: {} })).toMatchObject([{ title: 'Priya' }]);
    // What was said and the sound are never copied into the activity log.
    await s.ok('updateCallNote', { id, patch: { transcript: 'My secret words.' } });
    const log = s.ctx.db.prepare('SELECT group_concat(details) FROM audit_log').pluck().get();
    expect(log).not.toContain('secret words');
    expect(log).not.toContain(sound.data);
    await s.ok('deleteCallNote', { id });
    expect(await s.ok('callNotes')).toEqual([]);
  });

  it('says plainly when this copy of SAM can’t write it down, and typing still works', async () => {
    const s = await owner({
      workspace: initWorkspace(tempDir('calls'), { name: 'Bloom' }),
      registry: builtInActions(),
    });
    expect(await s.ok('speechStatus')).toMatchObject({ ready: false });
    expect((await s.call('getSpeechLanguage', { language: 'de_DE' })).status).toBe(409);
    const { id } = await s.ok<CallNote>('addCallNote', { note: { kind: 'call', sound } });
    await s.ok('readCallNote', { id });
    expect((await done(s, id)).problem).toContain('type or paste');
    await s.ok('updateCallNote', { id, patch: { transcript: VISIT } });
    await s.ok('readCallNote', { id });
    expect((await done(s, id)).problem).toBe('The local AI is not set up yet');
  });

  it('does one thing at a time, and hides what goes wrong inside', async () => {
    let fail: () => void = () => undefined;
    const s = await shop({
      listener: fakeListener(
        () =>
          new Promise(
            (_, no) =>
              (fail = () => {
                no(new Error('secret path'));
              }),
          ),
      ),
    });
    const { id } = await s.ok<CallNote>('addCallNote', { note: { kind: 'call', sound } });
    await s.ok('readCallNote', { id });
    expect((await s.ok<View>('readCallNote', { id })).step).toBe('writing');
    fail();
    expect((await done(s, id)).problem).toBe('Something went wrong. Try again.');
  });
});

describe('74, 77 and 110 over the app API', () => {
  it('keeps the choices for owners and admins', async () => {
    const s = await shop();
    const staff = await teammate(s.ctx, s.base, 'staff');
    expect(await staff('keepCurrent')).toBe(200);
    expect(await staff('findFixes')).toBe(200);
    for (const [op, args] of [
      ['saveKeepCurrent', { field: 'phone', choice: 'save' }],
      ['addKeepField', { field: 'address' }],
      ['saveDealProgressRule', { rule: {} }],
      ['getSpeechLanguage', { language: 'de_DE' }],
    ] as const) {
      expect(await staff(op, args)).toBe(403);
    }
    const viewer = await teammate(s.ctx, s.base, 'viewer');
    expect(await viewer('addCallNote', { note: { kind: 'call', transcript: 'x' } })).toBe(403);
    await s.ok('saveKeepCurrent', { field: 'phone', choice: 'save' });
    expect(await s.ok('addKeepField', { field: 'address' })).toMatchObject([
      { field: 'phone', choice: 'save' },
      {},
      { field: 'address', hasField: true },
      {},
      {},
    ]);
    const stageId = ensureDefaultPipeline(s.ctx).stages[1]?.id;
    const rule = { stageId, whenText: 'They ask for a quote', automatic: false };
    expect(await s.ok('saveDealProgressRule', { rule })).toEqual([rule]);
    expect(await s.ok('dealProgressRules')).toEqual([rule]);
  });

  it('lets someone who sees only their own records work with their own notes', async () => {
    const s = await shop();
    const staff = await teammate(s.ctx, s.base, 'staff');
    const id = s.ctx.db
      .prepare("SELECT id FROM users WHERE email = 'staff@bloom.example'")
      .pluck()
      .get() as string;
    const { id: ours } = await s.ok<CallNote>('addCallNote', {
      note: { kind: 'call', transcript: 'x', contactId: null },
    });
    setUserAccess(s.ctx, id, { sees: 'own', team: null });
    expect(await staff('addCallNote', { note: { kind: 'visit', transcript: VISIT } })).toBe(200);
    const mine = s.ctx.db
      .prepare('SELECT id FROM call_notes WHERE created_by = ?')
      .pluck()
      .get(id) as string;
    expect(await staff('callNote', { id: ours })).toBe(404);
    expect(await staff('deleteCallNote', { id: ours })).toBe(404);
    expect(await staff('readCallNote', { id: mine })).toBe(200);
    await done(s, mine);
    const changes = s.ctx.db
      .prepare('SELECT change_id FROM ai_suggestions WHERE note_id = ? ORDER BY change_id')
      .pluck()
      .all(mine) as string[];
    expect(changes).toHaveLength(3);
    for (const change of changes) {
      expect(await staff('decideChange', { id: change, approve: true })).toBe(200);
    }
    const statuses = s.ctx.db.prepare('SELECT DISTINCT status FROM pending_changes').pluck().all();
    expect(statuses).toEqual(['applied']);
    expect(await staff('findFixes')).toBe(403);
  });

  it('looks at new emails in the background', async () => {
    const ctx = makeCtx();
    const bg = createBackground(ctx, { model: null, chatModel: fakeModel() });
    await bg.runJob('details');
    const id = ctx.newId();
    ctx.db
      .prepare(
        "INSERT INTO contacts (id, first_name, created_at, updated_at) VALUES (?, 'Ann', '2026-12-03', '2026-12-03')",
      )
      .run(id);
    recordEvent(ctx, {
      type: 'email.saved',
      contactId: id,
      source: 'system',
      properties: { direction: 'in', text: 'My new number is 07700 900456.' },
    });
    await bg.runJob('details');
    expect(ctx.db.prepare('SELECT summary FROM pending_changes').pluck().all()).toEqual([
      'Ann: add the phone 07700900456',
    ]);
  });
});
