import { describe, expect, it } from 'vitest';
import { createSnippet, fillSnippet } from '../src/channels/snippets.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { builtInActions } from '../src/workflows/actions.js';
import {
  drain,
  enrollContact,
  enrollmentSteps,
  listPendingApprovals,
} from '../src/workflows/engine.js';
import { exportWorkflow, importWorkflow } from '../src/workflows/share.js';
import {
  deleteSharedValue,
  listSharedValues,
  saveSharedValue,
} from '../src/workflows/sharedValues.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const registry = builtInActions();
const manual = (nodes: unknown[]) => ({
  trigger: { type: 'manual' },
  entry: (nodes[0] as { id: string }).id,
  nodes,
});
const note = (text: string) =>
  manual([{ id: 'n', type: 'action', action: 'add_note', params: { text }, next: null }]);

describe('shared values', () => {
  it('fills in everywhere and changes in one place', async () => {
    const ctx = makeCtx();
    expect(saveSharedValue(ctx, { name: 'Shop phone', value: ' 020 7946 0000 ' })).toMatchObject({
      name: 'shop_phone',
      value: '020 7946 0000',
    });
    const c = createContact(ctx, { firstName: 'Ann', email: 'a@b.co' });
    const wf = createWorkflow(ctx, registry, {
      name: 'Deal',
      definition: manual([
        {
          id: 'd',
          type: 'action',
          action: 'create_deal',
          params: { name: 'Call {{shared.shop_phone}} for {{firstName}}' },
          next: 'q',
        },
        {
          id: 'q',
          type: 'approval',
          question: 'Ring {{shared.shop_phone}}?',
          approved: null,
          rejected: null,
        },
      ]),
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, c.id);
    saveSharedValue(ctx, { name: 'shop_phone', value: '{{lastName}} 555' });
    await drain(ctx, registry);
    // A value is only ever text, so a tag inside it stays as it is.
    expect(ctx.db.prepare('SELECT name FROM deals').pluck().get()).toBe(
      'Call { {lastName}} 555 for Ann',
    );
    expect(listPendingApprovals(ctx)[0]?.question).toContain('555?');
    expect(listSharedValues(ctx)).toHaveLength(1);

    saveSharedValue(ctx, { name: 'price', value: '£20' });
    const t = createTemplate(ctx, {
      name: 'Offer',
      subject: 'Now {{shared.price}}',
      body: 'Only {{shared.price}}',
    });
    expect(() =>
      createTemplate(ctx, { name: 'Bad', subject: '{{shared.nope}}', body: 'x' }),
    ).toThrow('shared.nope');
    const s = createSnippet(ctx, { shortcut: 'price', body: 'It is {{shared.price}}' });
    expect(fillSnippet(ctx, s.id, c.id)).toContain('£20');
    expect(() => {
      deleteSharedValue(ctx, 'price');
    }).toThrow(`the email “${t.name}”, the snippet “price”`);
  });

  it('refuses keys and passwords but not ordinary links', () => {
    const ctx = makeCtx();
    const save = (name: string, value: string) => () => saveSharedValue(ctx, { name, value });
    for (const [name, value] of [
      ['stripe', 'sk_live_abcdef123456'],
      ['api key', 'hello'],
      ['wifi password', 'roses'],
      ['x', 'a1b2c3d4e5f6a7b8c9'],
      ['x', 'https://api.example/x?key=a1b2c3d4e5f6a7b8c9'],
      ['x', 'https://hooks.example/services/T000'],
    ] as const) {
      expect(save(name, value), value).toThrow('Settings > Connections');
    }
    expect(save('pay', 'https://pay.example/l/a1b2c3d4e5f6a7b8c9')).not.toThrow();
    expect(save('iban', 'GB29 NWBK 6016 1331 9268 19')).not.toThrow();
    expect(save('1st', 'x')).toThrow('a letter first');
  });

  it('must exist before it is used, and stays while it is', async () => {
    const ctx = makeCtx();
    const make = () =>
      createWorkflow(ctx, registry, { name: 'Note', definition: note('{{shared.hours}}') });
    expect(make).toThrow('there is no shared value called “hours”');
    saveSharedValue(ctx, { name: 'hours', value: '9 to 5' });
    const wf = make();
    expect(() => {
      deleteSharedValue(ctx, 'hours');
    }).toThrow('still used in the automation “Note”');
    const file = JSON.stringify(exportWorkflow(ctx, registry, wf.id));
    expect(file).toContain('"kind":"shared value"');
    const to = makeCtx();
    expect(() => importWorkflow(to, registry, file)).toThrow('no shared value called “hours”');
    const unlisted = JSON.stringify({ ...(JSON.parse(file) as object), uses: [] });
    expect(() => importWorkflow(to, registry, unlisted)).toThrow('no shared value called “hours”');
    saveSharedValue(to, { name: 'hours', value: '10 to 4' });
    expect(importWorkflow(to, registry, file).workflow.name).toBe('Note');

    const c = createContact(ctx, { firstName: 'Ann' });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const e = enrollContact(ctx, wf.id, c.id);
    await drain(ctx, registry);
    expect(enrollmentSteps(ctx, e.id).find((s) => s.nodeId === 'n')?.outcome).toBe('done');
    expect(() => {
      deleteSharedValue(ctx, 'nope');
    }).toThrow('Shared value');
  });

  it('holds a limited number', () => {
    const ctx = makeCtx();
    for (let i = 0; i < 200; i += 1) saveSharedValue(ctx, { name: `v${String(i)}`, value: 'x' });
    expect(() => saveSharedValue(ctx, { name: 'more', value: 'x' })).toThrow('at most 200');
    expect(saveSharedValue(ctx, { name: 'v1', value: 'y' }).value).toBe('y');
  });
});
