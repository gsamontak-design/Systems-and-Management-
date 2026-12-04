import { describe, expect, it } from 'vitest';
import { listNotes, listTasks } from '../src/crm/activities.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import {
  createPlaybook,
  deletePlaybook,
  getPlaybook,
  listPlaybooks,
  runPlaybook,
  updatePlaybook,
  type PlaybookInput,
} from '../src/crm/playbooks.js';
import { contactTimeline } from '../src/events/events.js';
import { makeCtx } from './helpers.js';

const discovery: PlaybookInput = {
  name: 'Discovery call',
  description: 'First call with a new lead',
  questions: [
    { key: 'phone', label: 'Best number', type: 'text', saveTo: 'phone' },
    { key: 'date', label: 'Wedding date', type: 'text', required: true },
    { key: 'guests', label: 'Guests', type: 'number', saveTo: 'custom.guests' },
    { key: 'venue', label: 'Venue booked?', type: 'yesno' },
    { key: 'style', label: 'Style', type: 'choice', options: ['Classic', 'Wild'] },
    { key: 'notes', label: 'Anything else', type: 'long' },
  ],
};

function setup() {
  const ctx = makeCtx();
  defineCustomField(ctx, { objectType: 'contact', key: 'guests', label: 'Guests', type: 'number' });
  return ctx;
}

describe('call scripts', () => {
  it('creates, changes and removes scripts, with checks', () => {
    const ctx = setup();
    const p = createPlaybook(ctx, discovery);
    expect(getPlaybook(ctx, p.id).questions).toHaveLength(6);
    expect(() => createPlaybook(ctx, discovery)).toThrow('already a call script');
    const bad = (questions: PlaybookInput['questions']) => () =>
      createPlaybook(ctx, { name: 'Bad', questions });
    expect(
      bad([
        { key: 'a', label: 'A', type: 'text', saveTo: 'phone' },
        { key: 'a', label: 'B', type: 'choice' },
        { key: 'c', label: 'C', type: 'text', options: ['x', 'y'], saveTo: 'phone' },
        { key: 'd', label: 'D', type: 'text', saveTo: 'custom.nope' },
      ]),
    ).toThrow(
      'two questions are called a; "B" needs choices; only choice questions have choices ("C"); two questions save to phone; "D" saves to unknown field nope',
    );
    const two = createPlaybook(ctx, {
      name: 'Check-in',
      questions: [{ key: 'ok', label: 'Happy?', type: 'yesno' }],
    });
    expect(() => updatePlaybook(ctx, two.id, { ...discovery })).toThrow('already');
    expect(updatePlaybook(ctx, two.id, { name: 'Check in', questions: two.questions }).name).toBe(
      'Check in',
    );
    expect(listPlaybooks(ctx).map((x) => x.name)).toEqual(['Check in', 'Discovery call']);
    deletePlaybook(ctx, two.id);
    expect(() => getPlaybook(ctx, two.id)).toThrow('not found');
  });

  it('saves answers as a note, fills in details, and makes a follow-up', () => {
    const ctx = setup();
    const p = createPlaybook(ctx, discovery);
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const run = (answers: Record<string, string | number | boolean>, followUpInDays?: number) =>
      runPlaybook(ctx, p.id, ann.id, {
        answers,
        ...(followUpInDays === undefined ? {} : { followUpInDays }),
      });
    expect(() => run({ phone: '07700 900123' })).toThrow('Answer "Wedding date"');
    expect(() => run({ date: 'June', guests: 'lots' })).toThrow('"Guests" needs a number');
    expect(() => run({ date: 'June', venue: 'maybe' })).toThrow('"Venue booked?" needs yes or no');
    expect(() => run({ date: 'June', style: 'Boho' })).toThrow('needs one of: Classic, Wild');
    expect(() => run({ date: 'June', zip: 'x' })).toThrow('Not in this call script: zip');

    const r = run(
      {
        phone: '07700 900123',
        date: ' 12 June ',
        guests: '80',
        venue: 'yes',
        style: 'Wild',
        notes: '',
      },
      3,
    );
    expect(r.contact.phone).toBe('07700900123');
    expect(getContact(ctx, ann.id).custom).toEqual({ guests: 80 });
    expect(r.note.body).toBe(
      'Discovery call\n- Best number: 07700 900123\n- Wedding date: 12 June\n- Guests: 80\n- Venue booked?: Yes\n- Style: Wild',
    );
    expect(r.task).toMatchObject({
      title: 'Follow up with Ann (Discovery call)',
      contactId: ann.id,
    });
    expect(r.task?.dueAt).toBe(new Date(ctx.now().getTime() + 3 * 86_400_000).toISOString());
    expect(contactTimeline(ctx, ann.id).items.some((e) => e.type === 'playbook.completed')).toBe(
      true,
    );

    // Only a note when nothing is saved to the contact; no task unless asked.
    const again = run({ date: 'July', venue: false });
    expect(again.task).toBeNull();
    expect(again.note.body).toContain('Venue booked?: No');
    expect(listNotes(ctx, { contactId: ann.id })).toHaveLength(2);
    expect(listTasks(ctx, { contactId: ann.id }).items).toHaveLength(1);
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    expect(
      runPlaybook(ctx, p.id, bo.id, { answers: { date: 'May' }, followUpInDays: 0 }).task?.title,
    ).toBe('Follow up with bo@mail.example (Discovery call)');
    const nobody = createPlaybook(ctx, {
      name: 'Opt',
      questions: [{ key: 'a', label: 'A', type: 'text' }],
    });
    expect(() => runPlaybook(ctx, nobody.id, bo.id, { answers: {} })).toThrow('at least one');
  });
});
