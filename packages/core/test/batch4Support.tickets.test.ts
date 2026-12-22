import { describe, expect, it } from 'vitest';
import {
  addTicketStep,
  createAsset,
  createContact,
  createTicket,
  createTicketTemplate,
  createUser,
  defineCustomField,
  deletePlanRule,
  deleteTicketType,
  getOwnFields,
  getTicket,
  listPlanRules,
  listSavedViews,
  listTickets,
  listTicketTypes,
  removeTicketStep,
  replyToTicket,
  saveOwnFields,
  savePlanRule,
  saveTicketType,
  saveView,
  seenBy,
  setTicketStepDone,
  ticketFields,
  ticketFromTemplate,
  ticketPresence,
  ticketSteps,
  unseenOnTicket,
  updateTicket,
  assertDetailsFilled,
  type User,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function kinds() {
  const ctx = makeCtx();
  const field = (label: string, more: object = {}) =>
    defineCustomField(ctx, {
      objectType: 'ticket',
      key: label.toLowerCase().replace(' ', '_'),
      label,
      type: 'text',
      ...more,
    });
  field('Room', { type: 'select', options: ['Kitchen', 'Bathroom'] });
  field('Serial');
  field('Leaks', { type: 'number' });
  field('Everywhere');
  const repair = saveTicketType(ctx, {
    name: 'Repair',
    fields: [
      { key: 'serial', required: true },
      { key: 'room', required: false },
      { key: 'leaks', required: false },
    ],
  });
  const refund = saveTicketType(ctx, { name: 'Refund', fields: [] });
  return { ctx, field, repair, refund };
}
const texts = (ctx: Parameters<typeof ticketSteps>[0], id: string) =>
  ticketSteps(ctx, id).map((s) => s.text);

describe('kinds of ticket', () => {
  it('asks each kind for its own details, and everyone for the rest', () => {
    const { ctx, repair, refund } = kinds();
    const asked = (typeId: string | null) => {
      const t = createTicket(ctx, { subject: 'x', channel: 'manual', typeId });
      return ticketFields(ctx, t.id).fields.map((f) => [f.key, f.needed]);
    };
    expect(asked(repair.id)).toEqual([
      ['serial', true],
      ['room', false],
      ['leaks', false],
      ['everywhere', false],
    ]);
    expect(asked(refund.id)).toEqual([['everywhere', false]]);
    expect(asked(null)).toEqual([['everywhere', false]]);
    expect(listTicketTypes(ctx).map((t) => [t.name, t.tickets])).toEqual([
      ['Refund', 1],
      ['Repair', 1],
    ]);
    expect(listTickets(ctx, { typeId: repair.id }).items).toHaveLength(1);
  });

  it('keeps what was filled in when the kind changes, and checks what is needed at the end', () => {
    const { ctx, repair, refund } = kinds();
    const t = createTicket(ctx, {
      subject: 'x',
      channel: 'manual',
      typeId: repair.id,
      custom: { room: 'Kitchen' },
    });
    expect(() => {
      assertDetailsFilled(ctx, t.id);
    }).toThrow('Before this is solved, fill in: Serial');
    // Someone who may not see the field is not stopped by it.
    expect(() => {
      assertDetailsFilled(ctx, t.id, ['ticket.custom.serial']);
    }).not.toThrow();
    updateTicket(ctx, t.id, { typeId: refund.id });
    expect(() => {
      assertDetailsFilled(ctx, t.id);
    }).not.toThrow();
    expect(getOwnFields(ctx, 'ticket', t.id)).toEqual({ room: 'Kitchen' });
    updateTicket(ctx, t.id, { typeId: repair.id });
    saveOwnFields(ctx, 'ticket', t.id, { serial: 'A1' });
    expect(() => {
      assertDetailsFilled(ctx, t.id);
    }).not.toThrow();
  });

  it('refuses names, fields and kinds that do not work', () => {
    const { ctx, field, repair } = kinds();
    field('Twice', { type: 'number', formula: '{leaks} * 2' });
    const bad = (fields: { key: string; required: boolean }[], name = 'New') =>
      saveTicketType(ctx, { name, fields });
    expect(() => bad([], 'repair')).toThrow('already a kind');
    expect(() => bad([{ key: 'gone', required: false }])).toThrow('was not found');
    expect(() => bad([{ key: 'twice', required: true }])).toThrow('fills itself in');
    expect(() =>
      bad([
        { key: 'room', required: true },
        { key: 'room', required: true },
      ]),
    ).toThrow('twice');
    expect(() => saveTicketType(ctx, { name: 'x' }, 'none')).toThrow('was not found');
    expect(() => createTicket(ctx, { subject: 'x', channel: 'manual', typeId: 'none' })).toThrow(
      'was not found',
    );
    expect(() => ticketFields(ctx, 'none')).toThrow('was not found');
    expect(saveTicketType(ctx, { name: 'Mending' }, repair.id).fields).toHaveLength(3);
  });

  it('keeps the tickets of a kind that is deleted, but not while a rule is about it', () => {
    const { ctx, repair } = kinds();
    const t = createTicket(ctx, { subject: 'x', channel: 'manual', typeId: repair.id });
    const rule = savePlanRule(ctx, {
      name: 'Repairs',
      conditions: [{ fact: 'type', how: 'is', value: repair.id }],
      steps: ['Order part'],
    });
    expect(() => {
      deleteTicketType(ctx, repair.id);
    }).toThrow('“Repairs” is about “Repair”');
    deletePlanRule(ctx, rule.id);
    deleteTicketType(ctx, repair.id);
    expect(getTicket(ctx, t.id).typeId).toBeNull();
  });

  it('does not show a field that is hidden from someone, nor the rules about it', async () => {
    const { ctx } = kinds();
    savePlanRule(ctx, {
      name: 'Serial known',
      conditions: [{ fact: 'custom.serial', how: 'filled', value: '' }],
      steps: ['Check warranty'],
    });
    const kim = createUser(ctx, {
      email: 'kim@x.com',
      name: 'Kim',
      role: 'staff',
      password: 'correct horse battery',
    });
    const limited: User = { ...kim, hiddenFields: ['ticket.custom.serial'] };
    await seenBy(ctx, limited, (c) => {
      expect(listTicketTypes(c)[1]?.fields.map((f) => f.key)).toEqual(['room', 'leaks']);
      expect(listPlanRules(c)).toEqual([]);
    });
  });

  it('opens a ticket about equipment for whoever has it', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
    const boiler = createAsset(ctx, { name: 'Boiler', contactId: ann.id });
    const t = createTicket(ctx, { subject: 'Boiler', channel: 'manual', assetId: boiler.id });
    expect(t).toMatchObject({ assetId: boiler.id, contactId: ann.id });
    expect(() => createTicket(ctx, { subject: 'x', channel: 'manual', assetId: 'none' })).toThrow(
      'was not found',
    );
  });
});

describe('a plan that adapts', () => {
  it('adds steps when a fact arrives and takes back what no longer fits', () => {
    const { ctx, repair } = kinds();
    savePlanRule(ctx, {
      name: 'Kitchen',
      conditions: [
        { fact: 'type', how: 'is', value: repair.id },
        { fact: 'custom.room', how: 'is', value: 'Kitchen' },
      ],
      steps: ['Turn off water', 'Look under sink', 'Take photo'],
    });
    savePlanRule(ctx, {
      name: 'After photo',
      conditions: [{ fact: 'step', how: 'is', value: 'take photo' }],
      steps: ['Send photo to supplier', 'Take photo'],
    });
    const t = createTicket(ctx, { subject: 'x', channel: 'manual', typeId: repair.id });
    addTicketStep(ctx, t.id, 'Call back');
    saveOwnFields(ctx, 'ticket', t.id, { room: 'Kitchen' });
    expect(texts(ctx, t.id)).toEqual([
      'Call back',
      'Turn off water',
      'Look under sink',
      'Take photo',
    ]);
    const step = (text: string) => ticketSteps(ctx, t.id).find((s) => s.text === text)?.id ?? '';
    expect(ticketSteps(ctx, t.id)[1]?.because).toBe('Kitchen');
    // Removed by hand: it stays away while the rule keeps fitting.
    removeTicketStep(ctx, step('Look under sink'));
    setTicketStepDone(ctx, step('Take photo'), true, 'Sam');
    expect(texts(ctx, t.id)).toEqual([
      'Call back',
      'Turn off water',
      'Take photo',
      'Send photo to supplier',
    ]);
    // Another room: the step nobody ticked goes, the ticked one stays.
    saveOwnFields(ctx, 'ticket', t.id, { room: 'Bathroom' });
    expect(texts(ctx, t.id)).toEqual(['Call back', 'Take photo', 'Send photo to supplier']);
    setTicketStepDone(ctx, step('Take photo'), false, 'Sam');
    expect(texts(ctx, t.id)).toEqual(['Call back', 'Take photo']);
  });

  it('compares numbers, dates, tick boxes and priorities', () => {
    const { ctx, field } = kinds();
    field('Until', { type: 'date' });
    field('Urgent call', { type: 'boolean' });
    const rule = (name: string, fact: string, how: 'is' | 'over' | 'under' | 'empty', value = '') =>
      savePlanRule(ctx, { name, conditions: [{ fact, how, value }], steps: [name] });
    // These are asked for on every ticket, as no kind lists them.
    rule('late', 'custom.until', 'under', '2026-12-10');
    rule('ticked', 'custom.urgent_call', 'is', 'true');
    rule('nothing', 'custom.everywhere', 'empty');
    rule('hurry', 'priority', 'is', 'urgent');
    const t = createTicket(ctx, { subject: 'x', channel: 'manual' });
    expect(texts(ctx, t.id)).toEqual(['nothing']);
    saveOwnFields(ctx, 'ticket', t.id, {
      until: '2026-12-09',
      urgent_call: true,
      everywhere: 'yes',
    });
    updateTicket(ctx, t.id, { priority: 'urgent' });
    expect(texts(ctx, t.id).sort()).toEqual(['hurry', 'late', 'ticked']);
    saveOwnFields(ctx, 'ticket', t.id, { until: '2026-12-10' });
    expect(texts(ctx, t.id).sort()).toEqual(['hurry', 'ticked']);
  });

  it('counts over a number, and leaves a solved ticket as it was', () => {
    const { ctx, repair } = kinds();
    savePlanRule(ctx, {
      name: 'Many leaks',
      conditions: [{ fact: 'custom.leaks', how: 'over', value: '9' }],
      steps: ['Bring help'],
    });
    const t = createTicket(ctx, {
      subject: 'x',
      channel: 'manual',
      typeId: repair.id,
      custom: { leaks: 10 },
    });
    expect(texts(ctx, t.id)).toEqual(['Bring help']);
    updateTicket(ctx, t.id, { status: 'solved' });
    saveOwnFields(ctx, 'ticket', t.id, { leaks: 1 });
    expect(texts(ctx, t.id)).toEqual(['Bring help']);
  });

  it('does not double a step that a template has too', () => {
    const ctx = makeCtx();
    savePlanRule(ctx, {
      name: 'Hurry',
      conditions: [{ fact: 'priority', how: 'is', value: 'urgent' }],
      steps: ['Call back'],
    });
    const template = createTicketTemplate(ctx, {
      name: 'Leak',
      subject: 'Leak',
      priority: 'urgent',
      steps: ['call back', 'Visit'],
    });
    expect(texts(ctx, ticketFromTemplate(ctx, template.id).id)).toEqual(['Call back', 'Visit']);
  });

  it('refuses rules that can not work, and changes one', () => {
    const { ctx } = kinds();
    const save = (c: object, name = 'r', id?: string) =>
      savePlanRule(
        ctx,
        { name, conditions: [{ how: 'is', value: 'x', ...c }] as never, steps: ['s'] },
        id,
      );
    expect(() => save({ fact: 'custom.gone' })).toThrow('is gone');
    expect(() => save({ fact: 'custom.serial', how: 'over' })).toThrow('Only numbers and dates');
    expect(() => save({ fact: 'custom.leaks', how: 'over' })).toThrow('Only numbers and dates');
    expect(() => save({ fact: 'priority', how: 'over' })).toThrow('can only be compared');
    expect(() => save({ fact: 'priority', value: '' })).toThrow('needs a value');
    expect(() => save({ fact: 'type' })).toThrow('was not found');
    expect(() => save({ fact: 'priority' }, 'r', 'none')).toThrow('was not found');
    expect(() => {
      deletePlanRule(ctx, 'none');
    }).toThrow('was not found');
    const one = save({ fact: 'priority', value: 'low' }, 'One');
    expect(() => save({ fact: 'priority', value: 'low' }, 'one')).toThrow('already a rule');
    expect(save({ fact: 'priority', value: 'high' }, 'Uno', one.id).name).toBe('Uno');
    expect(listPlanRules(ctx)).toHaveLength(1);
  });
});

describe('views and working together', () => {
  it('saves views of the tickets apart from those of the deals', () => {
    const ctx = makeCtx();
    const sam = createUser(ctx, {
      email: 'sam@x.com',
      name: 'Sam',
      role: 'owner',
      password: 'correct horse battery',
    });
    saveView(ctx, { screen: 'tickets', name: 'Mine', settings: { who: 'me', show: 'all' } }, sam);
    saveView(ctx, { screen: 'deals', name: 'Mine', settings: {} }, sam);
    expect(listSavedViews(ctx, 'tickets', sam).map((v) => v.settings)).toEqual([
      { who: 'me', show: 'all' },
    ]);
    expect(() =>
      saveView(ctx, { screen: 'tickets', name: 'x', settings: { sort: 'amount' } as never }, sam),
    ).toThrow('view');
    createTicket(ctx, { subject: 'a', channel: 'manual', tags: ['VIP'] });
    createTicket(ctx, { subject: 'b', channel: 'manual' });
    expect(listTickets(ctx, { tag: 'vip' }).items.map((t) => t.subject)).toEqual(['a']);
    expect(listTickets(ctx, { upset: true }).items).toEqual([]);
  });

  it('tells who else is there, and forgets them after a while', () => {
    const ctx = makeCtx();
    const t = createTicket(ctx, { subject: 'a', channel: 'manual', body: 'Help' });
    const sam = { id: '1', name: 'Sam' };
    const kim = { id: '2', name: 'Kim' };
    expect(ticketPresence(ctx, t.id, sam, false).others).toEqual([]);
    expect(ticketPresence(ctx, t.id, kim, true).others).toEqual([{ name: 'Sam', writing: false }]);
    expect(ticketPresence(ctx, t.id, sam, false).others).toEqual([{ name: 'Kim', writing: true }]);
    ctx.advance(46_000);
    const other = createTicket(ctx, { subject: 'b', channel: 'manual' });
    expect(ticketPresence(ctx, other.id, kim, false).latest).toBeNull();
    expect(ticketPresence(ctx, t.id, sam, false).others).toEqual([]);
    expect(() => ticketPresence(ctx, 'none', sam, false)).toThrow('was not found');
  });

  it('notices an answer or a message that came in meanwhile', () => {
    const ctx = makeCtx();
    const t = createTicket(ctx, {
      subject: 'a',
      channel: 'manual',
      body: 'Help',
      email: 'a@x.com',
    });
    const seen = ticketPresence(ctx, t.id, { id: '1', name: 'Sam' }, false).latest;
    expect(unseenOnTicket(ctx, t.id, seen, 'Sam')).toBeNull();
    replyToTicket(ctx, t.id, { body: 'note', author: 'Kim', internal: true });
    replyToTicket(ctx, t.id, { body: 'mine', author: 'Sam' });
    expect(unseenOnTicket(ctx, t.id, seen, 'Sam')).toBeNull();
    replyToTicket(ctx, t.id, { body: 'Hi', author: 'Kim' });
    expect(unseenOnTicket(ctx, t.id, seen, 'Sam')).toMatch(/^Kim answered this customer/);
    expect(unseenOnTicket(ctx, t.id, null, 'Kim')).toMatch(/^The customer wrote|^Sam answered/);
  });
});
