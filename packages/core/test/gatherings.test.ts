import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { contactTimeline } from '../src/events/events.js';
import { createForm, setFormArchived, submitForm } from '../src/forms/forms.js';
import {
  cancelGathering,
  createGathering,
  deleteGathering,
  freePlaces,
  getGathering,
  inviteGuests,
  listGatherings,
  listGuests,
  markGuest,
  remindGuests,
  removeGuest,
  signUpGuest,
  updateGathering,
} from '../src/marketing/gatherings.js';
import { makeCtx, type TestCtx } from './helpers.js';

const START = '2026-12-10T18:00:00.000Z';

function setup(places: number | null = 1) {
  const ctx = makeCtx();
  const [ann, bo, cy] = ['ann', 'bo', 'cy'].map((n) => {
    ctx.advance(1000);
    return createContact(ctx, { email: `${n}@mail.example` }).id;
  }) as [string, string, string];
  const g = createGathering(ctx, { name: 'Open day', startsAt: START, place: 'Shop', places });
  const join = (id: string) => {
    ctx.advance(1000);
    return signUpGuest(ctx, g.id, id);
  };
  return { ctx, ann, bo, cy, g, join };
}
const statuses = (ctx: TestCtx, id: string) =>
  Object.fromEntries(
    listGuests(ctx, id).map((x): [string, string] => [x.name.split('@')[0] ?? '', x.status]),
  );
const types = (ctx: TestCtx, id: string) =>
  contactTimeline(ctx, id, { types: ['event.*'] })
    .items.map((e) => e.type)
    .reverse();

describe('events with sign-up', () => {
  it('checks the details', () => {
    const { ctx, g } = setup();
    expect(() =>
      createGathering(ctx, { name: 'X', startsAt: START, endsAt: '2026-12-10T17:00:00Z' }),
    ).toThrow('after the start');
    expect(() => createGathering(ctx, { name: 'X', startsAt: START, formId: 'no' })).toThrow(
      'not found',
    );
    expect(() => getGathering(ctx, 'no')).toThrow('not found');
    expect(
      updateGathering(ctx, g.id, {
        startsAt: '2026-12-10T19:00:00+01:00',
        onlineUrl: 'https://meet.example/x',
      }),
    ).toMatchObject({ startsAt: START, place: 'Shop', onlineUrl: 'https://meet.example/x' });
    expect(listGatherings(ctx)).toHaveLength(1);
    deleteGathering(ctx, g.id);
    expect(listGatherings(ctx)).toEqual([]);
  });

  it('fills the places, then the waiting list, which moves up by itself', () => {
    const { ctx, ann, bo, cy, g, join } = setup();
    expect(inviteGuests(ctx, g.id, [ann, bo])).toEqual({ invited: 2 });
    expect(inviteGuests(ctx, g.id, [ann])).toEqual({ invited: 0 });
    expect(join(ann)).toBe('coming');
    expect(join(ann)).toBe('coming');
    expect(join(cy)).toBe('waiting');
    expect(join(bo)).toBe('waiting');
    expect(freePlaces(getGathering(ctx, g.id))).toBe(0);
    removeGuest(ctx, g.id, ann);
    expect(statuses(ctx, g.id)).toEqual({ cy: 'coming', bo: 'waiting' });
    updateGathering(ctx, g.id, { places: null });
    expect(statuses(ctx, g.id)).toEqual({ cy: 'coming', bo: 'coming' });
    expect(types(ctx, ann)).toEqual(['event.invited', 'event.signed_up', 'event.left']);
    expect(types(ctx, bo)).toEqual(['event.invited', 'event.waitlisted', 'event.signed_up']);
    expect(contactTimeline(ctx, bo).items[0]?.properties).toMatchObject({
      name: 'Open day',
      startsAt: START,
      place: 'Shop',
      fromWaitingList: true,
    });
    expect(() => {
      removeGuest(ctx, g.id, ann);
    }).toThrow('not found');
  });

  it('notes who came, and nobody moves up once it has started', () => {
    const { ctx, ann, bo, cy, g, join } = setup();
    join(ann);
    join(bo);
    ctx.advance(30 * 86_400_000);
    markGuest(ctx, g.id, ann, 'missed');
    markGuest(ctx, g.id, bo, 'came');
    markGuest(ctx, g.id, bo, 'came');
    expect(getGathering(ctx, g.id).counts).toMatchObject({ came: 1, missed: 1, waiting: 0 });
    expect(types(ctx, bo)).toEqual(['event.waitlisted', 'event.attended']);
    expect(types(ctx, ann)).toEqual(['event.signed_up', 'event.missed']);
    expect(join(cy)).toBe('waiting');
    removeGuest(ctx, g.id, ann);
    removeGuest(ctx, g.id, bo);
    expect(statuses(ctx, g.id)).toEqual({ cy: 'waiting' });
    expect(() => {
      markGuest(ctx, g.id, ann, 'came');
    }).toThrow('not found');
  });

  it('cancelling tells those coming and waiting', () => {
    const { ctx, ann, bo, cy, g, join } = setup();
    join(ann);
    join(bo);
    inviteGuests(ctx, g.id, [cy]);
    expect(cancelGathering(ctx, g.id).cancelledAt).not.toBeNull();
    cancelGathering(ctx, g.id);
    expect(types(ctx, bo)).toEqual(['event.waitlisted', 'event.cancelled']);
    expect(types(ctx, cy)).toEqual(['event.invited']);
    expect(() => join(cy)).toThrow('was cancelled');
    expect(() => inviteGuests(ctx, g.id, [cy])).toThrow('was cancelled');
  });

  it('signs people up through a normal form, while the event is open', () => {
    const { ctx, g } = setup();
    const form = {
      name: 'Join',
      fields: [
        {
          key: 'email',
          label: 'Email',
          type: 'email' as const,
          required: true,
          saveTo: 'email' as const,
        },
      ],
    };
    createForm(ctx, { id: 'join', ...form });
    createForm(ctx, { id: 'old', ...form });
    setFormArchived(ctx, 'old', true);
    updateGathering(ctx, g.id, { formId: 'join' });
    expect(() => updateGathering(ctx, g.id, { formId: 'old' })).toThrow('switched off');
    const second = { name: 'Second', startsAt: START };
    expect(() => createGathering(ctx, { ...second, formId: 'join' })).toThrow(
      'already signs people up for “Open day”',
    );
    const answer = (n: string) =>
      submitForm(ctx, 'join', { email: `${n}@mail.example` }, { key: n });
    answer('dee');
    answer('dee');
    answer('eve');
    expect(statuses(ctx, g.id)).toEqual({ dee: 'coming', eve: 'waiting' });
    ctx.advance(30 * 86_400_000);
    answer('fay');
    expect(statuses(ctx, g.id)).toEqual({ dee: 'coming', eve: 'waiting' });
  });

  it('says once that it starts within a day, and again when it is moved', () => {
    const { ctx, ann, bo, g, join } = setup();
    join(ann);
    join(bo);
    expect(remindGuests(ctx)).toBe(0);
    const at = (hours: number) => new Date(ctx.now().getTime() + hours * 3_600_000).toISOString();
    updateGathering(ctx, g.id, { startsAt: at(20) });
    expect(remindGuests(ctx)).toBe(1);
    expect(remindGuests(ctx)).toBe(0);
    updateGathering(ctx, g.id, { startsAt: at(22) });
    expect(remindGuests(ctx)).toBe(1);
    expect(types(ctx, ann)).toEqual([
      'event.signed_up',
      'event.starting_soon',
      'event.starting_soon',
    ]);
  });

  it('merging keeps the better place; erasing frees it; both are in the export', () => {
    const { ctx, ann, bo, cy, g, join } = setup();
    join(ann);
    join(bo);
    join(cy);
    const other = createGathering(ctx, { name: 'Class', startsAt: START });
    signUpGuest(ctx, other.id, cy);
    mergeContacts(ctx, bo, ann);
    expect(statuses(ctx, g.id)).toEqual({ bo: 'coming', cy: 'waiting' });
    mergeContacts(ctx, bo, cy);
    expect(statuses(ctx, g.id)).toEqual({ bo: 'coming' });
    expect(statuses(ctx, other.id)).toEqual({ bo: 'coming' });
    expect(exportContactData(ctx, bo).eventSignUps).toMatchObject([
      { status: 'coming' },
      { status: 'coming' },
    ]);
    const dee = createContact(ctx, { email: 'dee@mail.example' }).id;
    join(dee);
    eraseContact(ctx, bo, 'bo@mail.example');
    expect(statuses(ctx, g.id)).toEqual({ dee: 'coming' });
  });
});
