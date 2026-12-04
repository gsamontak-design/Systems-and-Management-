import { describe, expect, it } from 'vitest';
import { createCompany, updateCompany } from '../src/crm/companies.js';
import { createContact, listContacts, updateContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { createDeal, listDeals, updateDeal } from '../src/crm/deals.js';
import { countContacts } from '../src/crm/segments.js';
import {
  findTeamMember,
  getLeadRotation,
  nextLeadOwner,
  saveLeadRotation,
} from '../src/crm/owners.js';
import { aiTools } from '../src/ai/tools.js';
import { contactTimeline } from '../src/events/events.js';
import { contactForEmail } from '../src/inbound/inbound.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function team() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const add = (name: string) =>
    createUser(asSam, {
      email: `${name.toLowerCase()}@bloom.example`,
      name,
      role: 'staff',
      password: PW,
    });
  return { ctx, asSam, sam, kim: add('Kim'), lee: add('Lee') };
}

describe('owners', () => {
  it('gives contacts, companies and deals an owner, and finds them by owner', () => {
    const { ctx, asSam, sam, kim } = team();
    const ann = createContact(ctx, { email: 'ann@mail.example', ownerId: kim.id });
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    expect(ann.ownerId).toBe(kim.id);
    expect(bo.ownerId).toBeNull();
    expect(listContacts(ctx, { ownerId: kim.id }).items.map((c) => c.id)).toEqual([ann.id]);
    expect(listContacts(ctx, { ownerId: 'none' }).items.map((c) => c.id)).toEqual([bo.id]);

    // Changing the owner is on the timeline; leaving it out keeps it.
    expect(updateContact(ctx, ann.id, { ownerId: sam.id }).ownerId).toBe(sam.id);
    expect(updateContact(ctx, ann.id, { firstName: 'Ann' }).ownerId).toBe(sam.id);
    const changes = contactTimeline(ctx, ann.id)
      .items.filter((e) => e.type === 'contact.updated')
      .map((e) => e.properties);
    expect(changes).toContainEqual({ changes: { ownerId: { from: kim.id, to: sam.id } } });
    expect(updateContact(ctx, ann.id, { ownerId: null }).ownerId).toBeNull();

    // Lists can pick contacts by owner, by id or by name.
    updateContact(ctx, bo.id, { ownerId: kim.id });
    expect(countContacts(ctx, { field: 'owner.name', op: 'eq', value: 'Kim' })).toBe(1);
    expect(countContacts(ctx, { field: 'ownerId', op: 'is_empty' })).toBe(1);

    const co = createCompany(ctx, { name: 'Acme', ownerId: kim.id });
    expect(co.ownerId).toBe(kim.id);
    expect(updateCompany(ctx, co.id, { ownerId: sam.id }).ownerId).toBe(sam.id);
    expect(updateCompany(ctx, co.id, { name: 'Acme Ltd' }).ownerId).toBe(sam.id);

    const deal = createDeal(ctx, { name: 'Wedding', ownerId: kim.id });
    const other = createDeal(ctx, { name: 'Party' });
    expect(listDeals(ctx, { ownerId: kim.id }).items.map((d) => d.id)).toEqual([deal.id]);
    expect(listDeals(ctx, { ownerId: 'none' }).items.map((d) => d.id)).toEqual([other.id]);
    expect(updateDeal(ctx, deal.id, { ownerId: sam.id }).ownerId).toBe(sam.id);
    expect(updateDeal(ctx, deal.id, { name: 'Big wedding' }).ownerId).toBe(sam.id);

    // Only people on the team who can still sign in can own things.
    setUserDisabled(asSam, kim.id, true);
    for (const fn of [
      () => createContact(ctx, { email: 'x@mail.example', ownerId: 'nobody' }),
      () => updateContact(ctx, ann.id, { ownerId: kim.id }),
      () => createCompany(ctx, { name: 'X', ownerId: kim.id }),
      () => updateCompany(ctx, co.id, { ownerId: kim.id }),
      () => createDeal(ctx, { name: 'X', ownerId: kim.id }),
      () => updateDeal(ctx, deal.id, { ownerId: kim.id }),
    ]) {
      expect(fn).toThrow('someone on the team who can sign in');
    }
    // Saving something else on a record whose owner was turned off still works.
    expect(updateContact(ctx, bo.id, { lastName: 'Ray' }).ownerId).toBe(kim.id);
  });

  it('shares new leads out in turn, skipping people who were turned off', () => {
    const { ctx, asSam, sam, kim, lee } = team();
    expect(getLeadRotation(ctx)).toEqual({ userIds: [], next: 0 });
    expect(nextLeadOwner(ctx)).toBeNull();
    expect(contactForEmail(ctx, 'first@mail.example').ownerId).toBeNull();

    expect(saveLeadRotation(ctx, { userIds: [kim.id, lee.id, kim.id] })).toEqual({
      userIds: [kim.id, lee.id],
      next: 0,
    });
    const owners = ['a', 'b', 'c'].map((n) => contactForEmail(ctx, `${n}@mail.example`).ownerId);
    expect(owners).toEqual([kim.id, lee.id, kim.id]);
    // Someone already known keeps their owner, and doesn't use up a turn.
    expect(contactForEmail(ctx, 'a@mail.example').ownerId).toBe(kim.id);
    expect(getLeadRotation(ctx).next).toBe(1);

    setUserDisabled(asSam, lee.id, true);
    expect(contactForEmail(ctx, 'd@mail.example').ownerId).toBe(kim.id);
    setUserDisabled(asSam, kim.id, true);
    expect(nextLeadOwner(ctx)).toBeNull();

    expect(() => saveLeadRotation(ctx, { userIds: [kim.id] })).toThrow('can sign in');
    expect(saveLeadRotation(ctx, { userIds: [sam.id] }).userIds).toEqual([sam.id]);
    expect(saveLeadRotation(ctx, { userIds: [] }).userIds).toEqual([]);
  });

  it('an automation step gives a contact an owner, by name or in turn', async () => {
    const { ctx, kim, lee } = team();
    const action = builtInActions().get('assign_owner');
    if (action === undefined) throw new Error('assign_owner is missing');
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const run = (params: Record<string, unknown>) =>
      action.run(
        { ctx, contactId: ann.id, workflowId: 'w', enrollmentId: 'e', stepKey: 's' },
        action.params.parse(params),
      );
    // Nobody to share out to yet: no owner.
    expect(await run({})).toEqual({ ownerId: null });
    expect(await run({ person: 'kim' })).toEqual({ ownerId: kim.id });
    expect(await run({ person: 'LEE@bloom.example' })).toEqual({ ownerId: lee.id });
    // In turn only when the contact has nobody.
    saveLeadRotation(ctx, { userIds: [kim.id] });
    expect(await run({})).toEqual({ ownerId: lee.id });
    updateContact(ctx, ann.id, { ownerId: null });
    expect(await run({})).toEqual({ ownerId: kim.id });
    await expect(async () => run({ person: 'Zed' })).rejects.toThrow('Nobody on the team');
  });

  it('finds team members by name or email, and lets the AI use owners', async () => {
    const { ctx, asSam, kim } = team();
    const kimTwo = createUser(asSam, {
      email: 'kim.two@bloom.example',
      name: 'Kim Park',
      role: 'staff',
      password: PW,
    });
    expect(findTeamMember(ctx, ' KIM ').id).toBe(kim.id);
    expect(findTeamMember(ctx, 'kim park').id).toBe(kimTwo.id);
    expect(findTeamMember(ctx, 'kim.two@bloom.example').id).toBe(kimTwo.id);
    expect(findTeamMember(ctx, 'Lee').name).toBe('Lee');
    expect(() => findTeamMember(ctx, 'Zed')).toThrow('Nobody on the team is called "Zed"');
    createUser(asSam, { email: 'jo1@bloom.example', name: 'Jo Ray', role: 'staff', password: PW });
    createUser(asSam, { email: 'jo2@bloom.example', name: 'Jo Day', role: 'staff', password: PW });
    expect(() => findTeamMember(ctx, 'jo')).toThrow('More than one person');
    expect(() => findTeamMember(ctx, '100%')).toThrow('Nobody');

    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const tool = (name: string) => {
      const t = aiTools().find((x) => x.name === name);
      if (t === undefined) throw new Error(name);
      return t;
    };
    const plan = (await tool('update_contact').run(ctx, { contact: 'Ann', owner: 'Kim' })) as {
      summary: string;
      apply: (c: Ctx) => unknown;
    };
    expect(plan.summary).toContain('owner to Kim');
    plan.apply(ctx);
    const found = (await tool('find_contacts').run(ctx, { owner: 'kim' })) as {
      contacts: { email: string }[];
    };
    expect(found.contacts.map((c) => c.email)).toEqual(['ann@mail.example']);
    expect(ann.ownerId).toBeNull();
  });
});
