import { describe, expect, it } from 'vitest';
import type { Ctx } from '../src/crm/context.js';
import { createContact } from '../src/crm/contacts.js';
import { createTemplate } from '../src/channels/templates.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { recordEvent } from '../src/events/events.js';
import { actorFor, createUser, getUser, setUserDisabled } from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import {
  checksOn,
  decideWorkflowCheck,
  getWorkflowCheck,
  lastApprovedDefinition,
  requestWorkflowCheck,
  setAutomationChecks,
  waitingWorkflowChecks,
} from '../src/workflows/checks.js';
import { contactTimeline } from '../src/events/events.js';
import { drain, enrollContact, nextScheduledRun } from '../src/workflows/engine.js';
import { compareWithReal, moveToReal } from '../src/workflows/share.js';
import {
  createWorkflow,
  getWorkflow,
  runningWorkflow,
  setWorkflowStatus,
  updateWorkflow,
} from '../src/workflows/store.js';
import { liveDefinitions } from '../src/workflows/uses.js';
import { makeCtx } from './helpers.js';

const registry = registerEmailActions(builtInActions(), {
  send: () => Promise.resolve({ providerMessageId: 'x' }),
});
const says = (message: string, extra: Record<string, unknown> = {}) => ({
  trigger: { type: 'event', eventType: 'form.submitted' },
  entry: 'a',
  nodes: [{ id: 'a', type: 'action', action: 'notify_team', params: { message }, next: null }],
  ...extra,
});

function team() {
  const ctx = makeCtx();
  const make = (name: string, role: 'owner' | 'admin' | 'staff') =>
    createUser(ctx, {
      email: `${name}@oak.test`,
      name,
      role,
      password: 'correct horse battery',
    });
  const people = {
    Olga: make('Olga', 'owner'),
    Adam: make('Adam', 'admin'),
    Stan: make('Stan', 'staff'),
  };
  const as = (who: keyof typeof people): Ctx => ({
    ...ctx,
    actor: actorFor(getUser(ctx, people[who].id)),
  });
  return { ctx, people, as };
}

describe('a colleague looks at an automation before it runs', () => {
  it('keeps a new one off until someone else says yes', () => {
    const { ctx, people, as } = team();
    const { Olga, Adam, Stan } = people;
    expect(setAutomationChecks(ctx, true)).toBe(true);
    expect(setAutomationChecks(ctx, true)).toBe(true);
    const wf = createWorkflow(as('Adam'), registry, { name: 'Hello', definition: says('one') });
    expect(() => setWorkflowStatus(as('Adam'), registry, wf.id, 'active')).toThrow(/colleague/);
    expect(getWorkflowCheck(ctx, Adam, wf.id)).toMatchObject({ on: true, status: 'none' });
    expect(() => decideWorkflowCheck(ctx, Olga, wf.id, { version: 1, approved: true })).toThrow(
      /Nobody is waiting/,
    );
    requestWorkflowCheck(ctx, Adam, wf.id, ' Please look ');
    expect(waitingWorkflowChecks(ctx)).toMatchObject([
      { name: 'Hello', askedBy: 'Adam', note: 'Please look' },
    ]);
    // Neither the maker nor someone who may not automate can say yes.
    for (const user of [Adam, Stan]) {
      expect(getWorkflowCheck(ctx, user, wf.id).mayDecide).toBe(false);
      expect(() => decideWorkflowCheck(ctx, user, wf.id, { version: 1, approved: true })).toThrow(
        /did not work on it/,
      );
    }
    const no = decideWorkflowCheck(ctx, Olga, wf.id, {
      version: 1,
      approved: false,
      answer: 'Too short',
    });
    expect(no).toMatchObject({ status: 'declined', decidedBy: 'Olga', answer: 'Too short' });
    expect(() => setWorkflowStatus(as('Olga'), registry, wf.id, 'active')).toThrow(/colleague/);
    requestWorkflowCheck(ctx, Adam, wf.id);
    decideWorkflowCheck(ctx, Olga, wf.id, { version: 1, approved: true });
    // A yes never switches it on by itself.
    expect(getWorkflow(ctx, wf.id).status).toBe('draft');
    expect(setWorkflowStatus(as('Adam'), registry, wf.id, 'active').status).toBe('active');
    expect(() => requestWorkflowCheck(ctx, Adam, wf.id)).toThrow(/already has its yes/);
  });

  it('runs a changed one as it was until the change has its yes', async () => {
    const { ctx, people, as } = team();
    const wf = createWorkflow(as('Adam'), registry, { name: 'Hello', definition: says('one') });
    setWorkflowStatus(as('Adam'), registry, wf.id, 'active');
    setAutomationChecks(as('Olga'), true);
    expect(getWorkflowCheck(ctx, people.Adam, wf.id)).toMatchObject({
      status: 'approved',
      answer: 'Was already running',
    });
    ctx.advance(1000);
    updateWorkflow(as('Adam'), registry, wf.id, { definition: says('two') });
    updateWorkflow(as('Olga'), registry, wf.id, { definition: says('three') });
    expect(getWorkflow(ctx, wf.id).version).toBe(3);
    expect(runningWorkflow(ctx, wf.id).version).toBe(1);
    expect(liveDefinitions(ctx)).toHaveLength(2);
    expect(lastApprovedDefinition(ctx, wf.id)).toEqual(says('one'));
    const said = async (email: string) => {
      const c = createContact(ctx, { email });
      recordEvent(ctx, { type: 'form.submitted', contactId: c.id, source: 'system' });
      await drain(ctx, registry);
      return contactTimeline(ctx, c.id)
        .items.filter((e) => e.type === 'team.notified')
        .map((e) => e.properties.message);
    };
    expect(await said('a@oak.test')).toEqual(['one']);
    const byHand = createContact(ctx, { email: 'h@oak.test' });
    expect(enrollContact(ctx, wf.id, byHand.id).version).toBe(1);

    // Everyone who could say yes worked on it: then an owner may, an admin may not.
    requestWorkflowCheck(ctx, people.Adam, wf.id);
    expect(getWorkflowCheck(ctx, people.Adam, wf.id).mayDecide).toBe(false);
    expect(() =>
      decideWorkflowCheck(ctx, people.Olga, wf.id, { version: 2, approved: true }),
    ).toThrow(/changed after/);
    decideWorkflowCheck(ctx, people.Olga, wf.id, { version: 3, approved: true });
    ctx.advance(1000);
    expect(await said('b@oak.test')).toEqual(['three']);
  });

  it('lets an owner who is alone say yes to their own', () => {
    const { ctx, people, as } = team();
    setAutomationChecks(ctx, true);
    const wf = createWorkflow(as('Olga'), registry, { name: 'Mine', definition: says('x') });
    requestWorkflowCheck(ctx, people.Olga, wf.id);
    expect(getWorkflowCheck(ctx, people.Olga, wf.id).mayDecide).toBe(false);
    setUserDisabled(ctx, people.Adam.id, true);
    expect(
      decideWorkflowCheck(ctx, people.Olga, wf.id, { version: 1, approved: true }).status,
    ).toBe('approved');
  });

  it('puts waiting changes to work when it is turned off, and lets SAM’s own sends through', () => {
    const { ctx, people, as } = team();
    expect(() => requestWorkflowCheck(ctx, people.Adam, 'nope')).toThrow(/not found|No /i);
    setAutomationChecks(ctx, true);
    const send = createWorkflow(as('Adam'), registry, { name: 'Send', definition: says('x') });
    setWorkflowStatus(as('Adam'), registry, send.id, 'active', 'A send');
    updateWorkflow(as('Adam'), registry, send.id, { definition: says('y') });
    expect(runningWorkflow(ctx, send.id).version).toBe(1);
    expect(nextScheduledRun(ctx, send.id)).toBeNull();
    expect(setAutomationChecks(ctx, false)).toBe(false);
    expect(checksOn(ctx)).toBe(false);
    expect(runningWorkflow(ctx, send.id).version).toBe(2);
    expect(() => requestWorkflowCheck(ctx, people.Adam, send.id)).toThrow(/just switch it on/);
  });
});

describe('moving an automation from the practice copy', () => {
  function pair() {
    const real = makeCtx();
    const email = createTemplate(real, { name: 'Welcome', subject: 'Hi', body: 'Hello' });
    const wf = createWorkflow(real, registry, {
      name: 'Greet',
      definition: {
        ...says('one'),
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'send_email',
            params: { templateId: email.id },
            next: null,
          },
        ],
      },
    });
    // A copy of the database, as the practice copy is.
    const practice = makeCtx();
    for (const table of ['email_templates', 'workflows', 'workflow_versions']) {
      for (const row of real.db.prepare(`SELECT * FROM ${table}`).all() as Record<
        string,
        unknown
      >[]) {
        const keys = Object.keys(row);
        practice.db
          .prepare(
            `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => `@${k}`).join(',')})`,
          )
          .run(row);
      }
    }
    return { real, practice, wf };
  }

  it('moves a change over, once, and asks when the real one changed too', () => {
    const { real, practice, wf } = pair();
    expect(compareWithReal(practice, real, wf.id).state).toBe('same');
    expect(() => moveToReal(practice, real, registry, wf.id)).toThrow(/same already/);
    updateWorkflow(practice, registry, wf.id, { definition: says('from practice') });
    expect(compareWithReal(practice, real, wf.id)).toMatchObject({
      state: 'different',
      changedThere: false,
    });
    expect(moveToReal(practice, real, registry, wf.id)).toMatchObject({
      version: 2,
      name: 'Greet',
    });
    updateWorkflow(real, registry, wf.id, { definition: says('changed there') });
    updateWorkflow(practice, registry, wf.id, { definition: says('again') });
    expect(compareWithReal(practice, real, wf.id).changedThere).toBe(true);
    expect(() => moveToReal(practice, real, registry, wf.id)).toThrow(/Someone changed/);
    moveToReal(practice, real, registry, wf.id, { evenIfChanged: true });
    expect(getWorkflow(real, wf.id)).toMatchObject({ version: 4, definition: says('again') });
  });

  it('brings a new one in switched off, joined to things of the same name', () => {
    const { real, practice } = pair();
    const own = createTemplate(practice, { name: 'Offer', subject: 'Hi', body: 'Hello' });
    const made = createWorkflow(practice, registry, {
      name: 'Send the offer',
      definition: {
        ...says('x'),
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'send_email',
            params: { templateId: own.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(practice, registry, made.id, 'active');
    expect(() => moveToReal(practice, real, registry, made.id)).toThrow(
      /there is no email template called “Offer”/,
    );
    const there = createTemplate(real, { name: 'offer', subject: 'Hi', body: 'Hello' });
    const moved = moveToReal(practice, real, registry, made.id);
    expect(moved).toMatchObject({ id: made.id, status: 'draft' });
    expect(JSON.stringify(moved.definition)).toContain(there.id);
    expect(compareWithReal(practice, real, made.id).state).toBe('same');
  });
});
