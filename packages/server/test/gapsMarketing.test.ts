import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  registerEmailActions,
  saveSettings,
  subscribe,
  tick,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import { owner, teammate } from './kit.js';

describe('app API: lists by hand, email health and second sends', () => {
  it('hand-picked lists: create, add, show on the contact, remove', async () => {
    const { ok, call, ids, ctx, base } = await owner();
    const list = await ok<{ id: string }>('createHandPickedList', { name: 'VIPs' });
    expect(await ok('addToList', { id: list.id, contactIds: [ids.ann] })).toEqual({ changed: 1 });
    expect(await ok('contactLists', { contactId: ids.ann })).toEqual([
      { id: list.id, name: 'VIPs' },
    ]);
    expect(await ok<unknown[]>('segments')).toContainEqual(
      expect.objectContaining({ id: list.id, size: 1 }),
    );
    expect(await ok('previewFilter', { filter: { inList: list.id } })).toMatchObject({ count: 1 });
    expect(await ok('removeFromList', { id: list.id, contactIds: [ids.ann] })).toEqual({
      changed: 1,
    });
    expect((await call('addToList', { id: 'nope', contactIds: [ids.ann] })).status).toBe(404);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('contactLists', { contactId: ids.ann })).toBe(200);
    expect(await viewer('emailHealth')).toBe(200);
    for (const op of ['createHandPickedList', 'addToList', 'removeFromList', 'sendAgain']) {
      expect(await viewer(op, {})).toBe(403);
    }
  });

  it('sends an email again, once, with the new subject', async () => {
    const sent: OutgoingEmail[] = [];
    const email: EmailTransport = {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    const registry = registerEmailActions(builtInActions(), email);
    const { ok, call, ids, ctx } = await owner({ channels: { email }, registry });
    saveSettings(ctx, { publicBaseUrl: 'https://t.bloom.example' });
    subscribe(ctx, ids.ann ?? '', { channel: 'email', basis: 'consent', source: 'form' });
    const t = await ok<{ id: string }>('createTemplate', {
      template: { name: 'Spring', subject: 'Spring', body: 'Hi', kind: 'marketing' },
    });
    await ok('sendEmail', { templateId: t.id, contactId: ids.ann });
    const again = { templateId: t.id, subject: 'Did you see this?' };
    expect(await ok('unopenedCount', { templateId: t.id })).toEqual({ people: 0 });
    expect((await call('sendAgain', again)).status).toBe(400);
    ctx.advance(86_400_000);
    expect(await ok('unopenedCount', { templateId: t.id })).toEqual({ people: 1 });
    expect((await call('sendAgain', { ...again, subject: ' ' })).status).toBe(400);
    expect(await ok('sendAgain', again)).toMatchObject({ enrolled: 1, skipped: 0 });
    expect((await call('sendAgain', again)).status).toBe(400);
    await tick(ctx, registry);
    expect(sent.map((e) => e.subject)).toEqual(['Spring', 'Did you see this?']);
    ctx.advance(2 * 86_400_000);
    expect(await ok('unopenedCount', { templateId: t.id })).toEqual({ people: 0 });
    expect(await ok('emailHealth')).toMatchObject({ sent: 2, verdict: 'too_few' });
  });
});
