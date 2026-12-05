import { describe, expect, it } from 'vitest';
import { addNote } from '../src/crm/activities.js';
import { createContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { createDeal } from '../src/crm/deals.js';
import { findMentions } from '../src/team/mentions.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

describe('@mentions in notes', () => {
  it('tells the people named, and only them', () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
    const add = (name: string, email: string) =>
      createUser(asSam, { email, name, role: 'staff', password: PW });
    const kim = add('Kim Lee', 'kim@bloom.example');
    const jo = add('Jo Park', 'jo@bloom.example');
    const jo2 = add('Jo Smith', 'jo2@bloom.example');
    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      firstName: 'Ann',
      ownerId: sam.id,
    });

    const names = (text: string) => findMentions(asSam, text).map((m) => m.name);
    expect(names('no one here')).toEqual([]);
    expect(names('@kim can you call?')).toEqual(['Kim Lee']);
    expect(names('ask @Kim Lee, and email kim@bloom.example')).toEqual(['Kim Lee']);
    expect(names('@Jo please')).toEqual([]); // two Jos: say which
    expect(names('@Jo Smith please')).toEqual(['Jo Smith']);
    expect(names('@Kimberly')).toEqual([]);
    expect(names('@Sam reminder to self')).toEqual([]); // not the writer

    addNote(asSam, { contactId: ann.id, body: 'Big order coming. @Kim can you quote?' });
    const forKim = listNotifications(ctx, kim.id);
    expect(forKim.items[0]?.text).toBe(
      'Sam mentioned you about Ann: Big order coming. @Kim can you quote?',
    );
    expect(forKim.newCount).toBe(1);
    // Jo does not own Ann and was not named.
    expect(listNotifications(ctx, jo.id).items.some((n) => n.type === 'team.mentioned')).toBe(
      false,
    );
    // Sam owns Ann, but a mention of Kim is Kim's.
    expect(listNotifications(ctx, sam.id).items.some((n) => n.type === 'team.mentioned')).toBe(
      false,
    );

    // On a deal with no contact.
    const deal = createDeal(ctx, { name: 'Wedding flowers' });
    addNote(asSam, { dealId: deal.id, body: '@Jo Smith over to you' });
    expect(listNotifications(ctx, jo2.id).items[0]?.text).toBe(
      'Sam mentioned you: @Jo Smith over to you',
    );

    setUserDisabled(asSam, kim.id, true);
    expect(names('@Kim')).toEqual([]);
  });
});
