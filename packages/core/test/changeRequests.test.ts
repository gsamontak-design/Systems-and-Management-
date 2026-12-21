import { describe, expect, it } from 'vitest';
import {
  createChangeRequest,
  decideChangeRequest,
  deleteChangeRequest,
  finishChangeRequest,
  getChangeRequest,
  listChangeRequests,
  requestChangeApproval,
  updateChangeRequest,
} from '../src/service/changeRequests.js';
import { createTicket, mergeTickets } from '../src/service/tickets.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';
const plan = {
  title: 'New router',
  reason: 'The old one drops calls',
  startsAt: '2026-12-10T18:00:00Z',
  endsAt: '2026-12-10T20:00:00Z',
  undoPlan: 'Plug the old one back in',
};

function setup() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam = { ...ctx, actor: actorFor(sam) };
  const add = (name: string, role: 'staff' | 'viewer') =>
    createUser(asSam, { email: `${name}@bloom.example`, name, role, password: PW });
  return { ctx, sam, kim: add('Kim', 'staff'), viewer: add('Vi', 'viewer') };
}

describe('change requests', () => {
  it('are approved by an admin or owner before they can be done', () => {
    const { ctx, sam, kim, viewer } = setup();
    const c = createChangeRequest(ctx, { ...plan, risk: 'high' });
    expect(c).toMatchObject({ number: 1, status: 'draft', risk: 'high' });
    expect(() => decideChangeRequest(ctx, sam, c.id, { decision: 'approved' })).toThrow(
      /isn't waiting/,
    );
    expect(() => finishChangeRequest(ctx, kim, c.id, { outcome: 'done' })).toThrow(
      /needs to be approved/,
    );
    expect(() => requestChangeApproval(ctx, viewer, c.id)).toThrow(/not allowed|permission|can/i);
    requestChangeApproval(ctx, kim, c.id);
    expect(requestChangeApproval(ctx, kim, c.id).status).toBe('pending');
    expect(listNotifications(ctx, sam.id).items.map((n) => n.text)).toContain(
      'Kim asks you to approve the change “New router”',
    );
    expect(listNotifications(ctx, kim.id).items).toEqual([]);
    expect(() => decideChangeRequest(ctx, kim, c.id, { decision: 'approved' })).toThrow();
    expect(getChangeRequest(ctx, c.id).status).toBe('pending');
    decideChangeRequest(ctx, sam, c.id, { decision: 'approved', note: 'After hours' });
    expect(listNotifications(ctx, kim.id).items.map((n) => n.text)).toEqual([
      'The change “New router” was approved by Sam: After hours',
    ]);
    expect(() => requestChangeApproval(ctx, kim, c.id)).toThrow(/already approved/);
    expect(() => finishChangeRequest(ctx, viewer, c.id, { outcome: 'done' })).toThrow();
    const done = finishChangeRequest(ctx, kim, c.id, { outcome: 'failed', note: 'Put it back' });
    expect(done).toMatchObject({
      status: 'failed',
      outcomeNote: 'Put it back',
      requestedByName: 'Kim',
      decidedByName: 'Sam',
    });
    expect(() => updateChangeRequest(ctx, c.id, { title: 'x' })).toThrow(/finished/);
    expect(() => {
      deleteChangeRequest(ctx, c.id);
    }).toThrow(/stays on record/);
  });

  it('need approval again when the plan changes', () => {
    const { ctx, sam, kim } = setup();
    const c = createChangeRequest(ctx, plan);
    requestChangeApproval(ctx, kim, c.id);
    decideChangeRequest(ctx, sam, c.id, { decision: 'approved' });
    expect(updateChangeRequest(ctx, c.id, { risk: 'high' })).toMatchObject({
      status: 'draft',
      decidedAt: null,
      requestedByName: null,
    });
    expect(() => finishChangeRequest(ctx, kim, c.id, { outcome: 'done' })).toThrow(/approved/);
    requestChangeApproval(ctx, kim, c.id);
    decideChangeRequest(ctx, sam, c.id, { decision: 'rejected', note: '' });
    expect(() => requestChangeApproval(ctx, kim, c.id)).toThrow(/already rejected/);
    deleteChangeRequest(ctx, c.id);
    expect(listChangeRequests(ctx)).toEqual([]);
  });

  it('need a time and an undo plan before asking, and sensible times', () => {
    const { ctx, kim } = setup();
    const c = createChangeRequest(ctx, { title: 'x', reason: 'y' });
    expect(c.risk).toBe('medium');
    expect(() => requestChangeApproval(ctx, kim, c.id)).toThrow(/how to undo it/);
    expect(() => updateChangeRequest(ctx, c.id, { endsAt: plan.endsAt })).toThrow(/end after/);
    expect(() =>
      createChangeRequest(ctx, { ...plan, startsAt: plan.endsAt, endsAt: plan.startsAt }),
    ).toThrow(/end after/);
    expect(() => getChangeRequest(ctx, 'nope')).toThrow(/not found/);
  });

  it('follow their tickets when those are merged', () => {
    const { ctx } = setup();
    const [a, b] = [createTicket(ctx, { subject: 'A' }), createTicket(ctx, { subject: 'B' })];
    const both = createChangeRequest(ctx, { ...plan, ticketIds: [a.id, b.id, a.id] });
    const one = createChangeRequest(ctx, { ...plan, ticketIds: [b.id] });
    expect(both.tickets.map((t) => t.subject)).toEqual(['A', 'B']);
    mergeTickets(ctx, a.id, b.id);
    expect(listChangeRequests(ctx, { ticketId: a.id }).map((c) => c.id)).toEqual([one.id, both.id]);
    expect(listChangeRequests(ctx, { ticketId: b.id })).toEqual([]);
    expect(updateChangeRequest(ctx, one.id, { ticketIds: [] }).tickets).toEqual([]);
    expect(() => updateChangeRequest(ctx, one.id, { ticketIds: ['nope'] })).toThrow(/not found/);
  });
});
