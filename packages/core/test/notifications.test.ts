import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { recordEvent } from '../src/events/events.js';
import { listNotifications, markNotificationsSeen } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

describe('team notifications', () => {
  it('shows each person what concerns them, and what is new since they looked', () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
    const kim = createUser(asSam, {
      email: 'kim@bloom.example',
      name: 'Kim',
      role: 'staff',
      password: PW,
    });
    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      firstName: 'Ann',
      ownerId: kim.id,
    });
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    recordEvent(ctx, {
      type: 'form.submitted',
      contactId: ann.id,
      properties: { formName: 'Wedding enquiry' },
    });
    recordEvent(ctx, { type: 'email.replied', contactId: bo.id });
    recordEvent(ctx, { type: 'team.notified', contactId: bo.id, properties: { message: '' } });
    recordEvent(ctx, {
      type: 'team.notified',
      anonymousId: 'x',
      properties: { message: 'Hello team' },
    });
    recordEvent(ctx, { type: 'email.opened', contactId: bo.id });
    ctx.advance(1000);

    expect(listNotifications(ctx, kim.id).items.map((n) => n.text)).toEqual([
      'Hello team',
      'A note about bo@mail.example',
      'bo@mail.example replied to an email',
      'Ann filled in “Wedding enquiry”',
    ]);
    // Ann is Kim's, so Sam doesn't see her enquiry.
    const forSam = listNotifications(ctx, sam.id, 500);
    expect(forSam.newCount).toBe(3);
    expect(forSam.items.every((n) => n.isNew)).toBe(true);
    markNotificationsSeen(ctx, sam.id);
    ctx.advance(1000);
    recordEvent(ctx, { type: 'deal.won', contactId: bo.id });
    const later = listNotifications(ctx, sam.id, 0);
    expect(later.newCount).toBe(1);
    expect(later.items).toEqual([
      expect.objectContaining({ text: 'A deal with bo@mail.example was won', isNew: true }),
    ]);
    recordEvent(ctx, { type: 'form.submitted', contactId: bo.id });
    expect(listNotifications(ctx, sam.id, 1).items[0]?.text).toBe(
      'bo@mail.example filled in a form',
    );
    expect(listNotifications(ctx, kim.id).newCount).toBe(6);
  });
});
