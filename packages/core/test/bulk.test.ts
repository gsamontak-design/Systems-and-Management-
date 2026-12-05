import { describe, expect, it } from 'vitest';
import { bulkContacts } from '../src/crm/bulk.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { createFirstOwner } from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import { contactRuns } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

describe('changing many contacts at once', () => {
  it('sets owner and stage, starts an automation, archives, and lists who was skipped', () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const ids = [ann.id, bo.id, ann.id];

    expect(bulkContacts(ctx, { ids, change: { kind: 'owner', ownerId: sam.id } })).toEqual({
      changed: 2,
      skipped: [],
    });
    expect(getContact(ctx, bo.id).ownerId).toBe(sam.id);
    expect(() => bulkContacts(ctx, { ids, change: { kind: 'owner', ownerId: 'nobody' } })).toThrow(
      'someone on the team',
    );
    bulkContacts(ctx, { ids, change: { kind: 'owner', ownerId: null } });
    expect(getContact(ctx, ann.id).ownerId).toBeNull();

    bulkContacts(ctx, { ids, change: { kind: 'stage', lifecycleStage: 'customer' } });
    expect(getContact(ctx, ann.id).lifecycleStage).toBe('customer');

    const registry = builtInActions();
    const wf = createWorkflow(ctx, registry, {
      name: 'Thank you',
      definition: {
        trigger: { type: 'manual' },
        entry: 'w',
        nodes: [{ id: 'w', type: 'wait', duration: { days: 3 }, next: null }],
      },
    });
    expect(() =>
      bulkContacts(ctx, { ids, change: { kind: 'automation', workflowId: wf.id } }),
    ).toThrow('Turn on "Thank you" first');
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    expect(
      bulkContacts(ctx, { ids: [ann.id], change: { kind: 'automation', workflowId: wf.id } })
        .changed,
    ).toBe(1);
    const again = bulkContacts(ctx, {
      ids: [ann.id, bo.id, 'gone'],
      change: { kind: 'automation', workflowId: wf.id },
    });
    expect(again.changed).toBe(1);
    expect(again.skipped.map((s) => s.id)).toEqual([ann.id, 'gone']);
    expect(contactRuns(ctx, bo.id)).toHaveLength(1);

    const archived = bulkContacts(ctx, {
      ids: [ann.id, 'gone'],
      change: { kind: 'archive', archived: true },
    });
    expect(archived).toMatchObject({ changed: 1, skipped: [{ id: 'gone' }] });
    expect(getContact(ctx, ann.id).archivedAt).not.toBeNull();
    expect(() =>
      bulkContacts(ctx, { ids: [], change: { kind: 'archive', archived: true } }),
    ).toThrow();
  });
});
