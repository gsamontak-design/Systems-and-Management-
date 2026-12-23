import { describe, expect, it } from 'vitest';
import {
  addNote,
  createTask,
  getTask,
  listTasks,
  setTaskDone,
  takeDueReminders,
  updateTask,
} from '../src/crm/activities.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import {
  applyCustomValues,
  defineCustomField,
  listCustomFields,
  type ObjectType,
} from '../src/crm/customFields.js';
import { customFieldUses, deleteCustomField } from '../src/crm/fieldUses.js';
import { logActivity } from '../src/crm/logging.js';
import { getOwnFields, saveOwnFields } from '../src/crm/ownFields.js';
import { nextInTurn } from '../src/crm/owners.js';
import { createProject, projectTasks } from '../src/crm/projects.js';
import {
  deleteProjectTemplate,
  listProjectTemplates,
  projectFromTemplate,
  saveProjectTemplate,
  templateFromProject,
} from '../src/crm/projectTemplates.js';
import { DEFAULT_TASK_TYPES, getTaskTypes, saveTaskTypes } from '../src/crm/taskTypes.js';
import { saveTerritory } from '../src/crm/territories.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { createInvoice } from '../src/revenue/invoices.js';
import { createQuote } from '../src/revenue/quotes.js';
import { saveSettings } from '../src/settings/settings.js';
import { bookSlot, createBookingPage } from '../src/service/booking.js';
import { createTicket } from '../src/service/tickets.js';
import { isAway, setAway, setTimeZone, whoCovers, zoneOf } from '../src/team/away.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';
const DAY = 86_400_000;

/** Sam (owner), Kim and Lee (staff); it is Thursday 3 December 2026, midnight UTC. */
function team() {
  const base = makeCtx();
  const sam = createFirstOwner(base, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const ctx = { ...base, actor: actorFor(sam) };
  const add = (name: string) =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@bloom.example`,
      name,
      role: 'staff',
      password: PW,
    });
  const kim = add('Kim');
  const lee = add('Lee');
  const as = (u: typeof sam): Ctx => ({ ...ctx, actor: actorFor(u) });
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'America/New_York',
  });
  return { ctx, sam, kim, lee, as };
}

describe('time away and stand-ins', () => {
  it('gives new work to the stand-in, and on to theirs, without ever going round in circles', () => {
    const { ctx, sam, kim, lee, as } = team();
    const days = { from: '2026-12-02', until: '2026-12-05' };
    expect(setAway(as(kim), kim.id, { ...days, standInId: lee.id })).toMatchObject({
      awayFrom: '2026-12-02',
      awayUntil: '2026-12-05',
      standInId: lee.id,
    });
    expect(isAway(ctx, kim.id)).toBe(true);
    expect(isAway(ctx, 'nobody')).toBe(false);
    expect(whoCovers(ctx, kim.id)).toBe(lee.id);
    expect(whoCovers(ctx, 'nobody')).toBeNull();

    expect(createTask(ctx, { title: 'Call', ownerId: kim.id }).ownerId).toBe(lee.id);
    expect(createTicket(ctx, { subject: 'Help', body: 'Hi', assignee: 'Kim' }).assignee).toBe(
      'Lee',
    );
    expect(createTicket(ctx, { subject: 'Help', body: 'Hi', assignee: 'Vans' }).assignee).toBe(
      'Vans',
    );
    expect(nextInTurn(ctx, [kim.id, sam.id], 0)).toEqual({ id: lee.id, next: 1 });
    saveTerritory(ctx, { name: 'All', ownerId: kim.id, rules: { countries: ['France'] } });
    const ann = createContact(ctx, { email: 'ann@x.example', country: 'France' });
    expect(getContact(ctx, ann.id).ownerId).toBe(lee.id);

    const page = createBookingPage(ctx, {
      title: 'Visit',
      durationMinutes: 30,
      hostIds: [kim.id],
    });
    const booked = (hour: string) =>
      bookSlot(ctx, {
        page: page.id,
        start: `2026-12-04T${hour}:00:00.000Z`,
        name: 'Ann',
        email: 'ann@x.example',
      }).hostId;
    expect(booked('15')).toBe(lee.id);

    // Lee is away too and Kim covers for Lee: nobody is in, so it stays with whoever it was for.
    setAway(as(lee), lee.id, { ...days, standInId: kim.id });
    expect(booked('16')).toBe(kim.id);
    expect(whoCovers(ctx, kim.id)).toBeNull();
    expect(createTask(ctx, { title: 'Call', ownerId: kim.id }).ownerId).toBe(kim.id);
    expect(nextInTurn(ctx, [kim.id, sam.id], 0)).toEqual({ id: sam.id, next: 0 });
    expect(nextInTurn(ctx, [kim.id, lee.id], 1)).toEqual({ id: lee.id, next: 0 });

    ctx.advance(4 * DAY); // Monday the 7th: everyone is back.
    expect(whoCovers(ctx, kim.id)).toBe(kim.id);
    expect(setAway(as(kim), kim.id, null).awayFrom).toBeNull();
  });

  it('lets people change only themselves, unless they manage the team', () => {
    const { ctx, sam, kim, lee, as } = team();
    const away = { from: '2026-12-02', until: '2026-12-05', standInId: null };
    expect(() => setAway(as(kim), lee.id, away)).toThrow();
    expect(setAway(as(sam), lee.id, away).awayFrom).toBe('2026-12-02');
    expect(() => setAway(ctx, sam.id, { ...away, standInId: sam.id })).toThrow('someone else');
    expect(() => setAway(ctx, sam.id, { ...away, standInId: 'x' })).toThrow();
    expect(() => setAway(ctx, sam.id, { ...away, until: '2026-12-01' })).toThrow('last day');
    setUserDisabled(ctx, kim.id, true);
    expect(() => setAway(ctx, sam.id, { ...away, standInId: kim.id })).toThrow();
    expect(whoCovers(ctx, kim.id)).toBeNull();
  });
});

describe('time zones and reminders', () => {
  it('reminds whoever does the task, in their own time zone', () => {
    const { ctx, sam, kim, as } = team();
    expect(zoneOf(ctx, kim.id)).toBe('America/New_York');
    expect(setTimeZone(as(kim), kim.id, 'Asia/Tokyo').timezone).toBe('Asia/Tokyo');
    expect(zoneOf(ctx, kim.id)).toBe('Asia/Tokyo');
    expect(() => setTimeZone(ctx, sam.id, 'Mars/Base')).toThrow('time zone');
    const at = '2026-12-03T01:00:00.000Z';
    createTask(ctx, { title: 'Send plan', ownerId: kim.id, dueAt: at, remindAt: at });
    const first = createTask(ctx, { title: 'First' });
    createTask(ctx, { title: 'Later', remindAt: at, waitsFor: [first.id] });
    ctx.advance(2 * 3_600_000);
    // "Later" can not start yet, so nobody is reminded of it.
    expect(takeDueReminders(ctx).map((t) => t.title)).toEqual(['Send plan']);
    expect(takeDueReminders(ctx)).toEqual([]);
    const texts = (id: string) => listNotifications(ctx, id).items.map((n) => n.text);
    expect(texts(kim.id)).toContain('Reminder: “Send plan”, due 3 Dec 2026, 10:00');
    expect(texts(sam.id).filter((t) => t.startsWith('Reminder'))).toEqual([]);
    setTaskDone(ctx, first.id, true);
    expect(takeDueReminders(ctx).map((t) => t.title)).toEqual(['Later']);
    expect(texts(sam.id)).toContain('Reminder: “Later”');
    expect(setTimeZone(as(kim), kim.id, null).timezone).toBeNull();
  });
});

describe('mentions', () => {
  it('tells everyone but the writer with @everyone or @team', () => {
    const { ctx, sam, kim, lee } = team();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    addNote(ctx, { contactId: ann.id, body: 'Hello @Everyone, see this' });
    addNote(ctx, { contactId: ann.id, body: 'Not @everyoneelse' });
    const told = (id: string) =>
      listNotifications(ctx, id).items.filter((n) => n.text.includes('mentioned')).length;
    expect([told(sam.id), told(kim.id), told(lee.id)]).toEqual([0, 1, 1]);
  });
});

describe('tasks: types, own fields, steps and waiting', () => {
  it('keeps the team’s own list of types', () => {
    const { ctx } = team();
    expect(getTaskTypes(ctx)).toEqual(DEFAULT_TASK_TYPES);
    expect(saveTaskTypes(ctx, ['Visit', 'Sample', 'Visit'])).toEqual(['Visit', 'Sample']);
    expect(getTaskTypes(ctx)).toEqual(['Visit', 'Sample']);
    expect(() => saveTaskTypes(ctx, [''])).toThrow();
    const t = createTask(ctx, { title: 'Bring samples', type: 'Sample' });
    expect(updateTask(ctx, t.id, { type: null }).type).toBeNull();
  });

  it('finishes a task only after its steps and the tasks it waits for', () => {
    const { ctx, kim } = team();
    const c = createContact(ctx, { email: 'ann@x.example' });
    const move = createTask(ctx, { title: 'Move office', contactId: c.id });
    const pack = createTask(ctx, { title: 'Pack', parentId: move.id });
    expect(pack).toMatchObject({ parentId: move.id, parentTitle: 'Move office', contactId: c.id });
    expect(getTask(ctx, move.id).steps).toEqual({ done: 0, total: 1 });
    expect(() => createTask(ctx, { title: 'Tape', parentId: pack.id })).toThrow('steps of its own');
    expect(() => setTaskDone(ctx, move.id, true)).toThrow('still has a step to finish');

    const boxes = createTask(ctx, { title: 'Buy boxes' });
    updateTask(ctx, pack.id, { waitsFor: [boxes.id] });
    expect(getTask(ctx, pack.id).waitsFor).toEqual([
      { id: boxes.id, title: 'Buy boxes', done: false },
    ]);
    expect(() => setTaskDone(ctx, pack.id, true)).toThrow('Finish “Buy boxes” first');
    // Buy boxes -> Move office -> Pack (its step) -> Buy boxes would never start.
    expect(() => updateTask(ctx, boxes.id, { waitsFor: [move.id] })).toThrow('never start');
    expect(() => updateTask(ctx, boxes.id, { waitsFor: [boxes.id] })).toThrow('never start');
    expect(() => updateTask(ctx, boxes.id, { waitsFor: ['nope'] })).toThrow();
    expect(getTask(ctx, boxes.id).waitsFor).toEqual([]);

    setTaskDone(ctx, boxes.id, true);
    setTaskDone(ctx, pack.id, true);
    expect(setTaskDone(ctx, move.id, true).status).toBe('done');
    expect(() => createTask(ctx, { title: 'More', parentId: move.id })).toThrow('is done');

    createTask(ctx, { title: 'Kim’s', ownerId: kim.id });
    expect(listTasks(ctx, { ownerId: kim.id }).items.map((t) => t.title)).toEqual(['Kim’s']);
    expect(listTasks(ctx, { ownerId: 'none' }).items).toHaveLength(3);
  });

  it('repeats a task with its steps, type, person and own fields', () => {
    const { ctx, kim } = team();
    defineCustomField(ctx, { objectType: 'task', key: 'room', label: 'Room', type: 'text' });
    const t = createTask(ctx, {
      title: 'Clean',
      dueAt: '2026-12-03T09:00:00.000Z',
      repeat: 'week',
      type: 'Visit',
      ownerId: kim.id,
      custom: { room: 'Hall' },
    });
    const step = createTask(ctx, { title: 'Mop', parentId: t.id });
    setTaskDone(ctx, step.id, true);
    setTaskDone(ctx, t.id, true);
    const [next] = listTasks(ctx, { status: 'open', ownerId: kim.id }).items;
    expect(next).toMatchObject({
      title: 'Clean',
      type: 'Visit',
      custom: { room: 'Hall' },
      dueAt: '2026-12-10T09:00:00.000Z',
      steps: { done: 0, total: 1 },
    });
    expect(() => updateTask(ctx, t.id, { custom: { floor: 'x' } })).toThrow('no such field');
    expect(updateTask(ctx, t.id, { custom: { room: null } }).custom).toEqual({});
  });
});

describe('own fields on more kinds of record', () => {
  it('works for tickets, invoices, and logged calls', () => {
    const { ctx } = team();
    const field = (objectType: ObjectType, type: 'text' | 'number' = 'text') =>
      defineCustomField(ctx, { objectType, key: 'site', label: 'Site', type });
    field('ticket');
    field('quote');
    const quote = createQuote(ctx, {
      title: 'Work',
      lines: [{ name: 'Work', quantity: 1, unitPrice: 5 }],
    });
    expect(saveOwnFields(ctx, 'quote', quote.id, { site: 'South' })).toEqual({ site: 'South' });
    field('invoice');
    const ticket = createTicket(ctx, { subject: 'Help', body: 'Hi' });
    expect(getOwnFields(ctx, 'ticket', ticket.id)).toEqual({});
    expect(saveOwnFields(ctx, 'ticket', ticket.id, { site: 'North' })).toEqual({ site: 'North' });
    expect(getOwnFields(ctx, 'ticket', ticket.id)).toEqual({ site: 'North' });
    const inv = createInvoice(ctx, { lines: [{ name: 'Work', quantity: 1, unitPrice: 5 }] });
    saveOwnFields(ctx, 'invoice', inv.id, { site: 'South' });
    expect(getOwnFields(ctx, 'invoice', inv.id)).toEqual({ site: 'South' });
    expect(() => getOwnFields(ctx, 'quote', 'nope')).toThrow('Quote');
    expect(() => getOwnFields(ctx, 'users' as 'quote', 'nope')).toThrow('kind of record');

    const def = field('activity', 'number');
    const c = createContact(ctx, { email: 'ann@x.example' });
    const log = { contactId: c.id, kind: 'call', outcome: 'connected' } as const;
    expect(deleteCustomField(ctx, field2(ctx).id)).toEqual({ records: 0 });
    const event = logActivity(ctx, { ...log, custom: { site: 4 } });
    expect(event.properties).toMatchObject({ custom: { site: 4 }, by: 'Sam' });
    expect(() => logActivity(ctx, { ...log, custom: { site: 'x' } })).toThrow('valid number');
    expect(customFieldUses(ctx, def.id).records).toBe(1);
    expect(() => deleteCustomField(ctx, def.id)).toThrow('already logged');
    // A calculated one is worked out from now on; what was logged stays as it was.
    defineCustomField(ctx, {
      objectType: 'activity',
      key: 'double',
      label: 'Double',
      type: 'number',
      formula: '{site} * 2',
    });
    expect(applyCustomValues(ctx, 'activity', {}, { site: 4 })).toEqual({ site: 4, double: 8 });
  });
});
const field2 = (ctx: Ctx) =>
  defineCustomField(ctx, { objectType: 'activity', key: 'spare', label: 'Spare', type: 'text' });

describe('project templates', () => {
  it('reuses a project’s tasks with dates counted from the start', () => {
    const { ctx, kim } = team();
    const p = createProject(ctx, { name: 'Smith kitchen', startsOn: '2026-12-01' });
    expect(() => templateFromProject(ctx, p.id, 'Kitchen')).toThrow('Add tasks');
    const design = createTask(ctx, {
      title: 'Design',
      projectId: p.id,
      dueAt: '2026-12-04T14:00:00.000Z',
      type: 'Visit',
    });
    ctx.advance(1000);
    const build = createTask(ctx, { title: 'Build', projectId: p.id, waitsFor: [design.id] });
    ctx.advance(1000);
    createTask(ctx, { title: 'Order wood', parentId: build.id });
    const t = templateFromProject(ctx, p.id, 'Kitchen');
    expect(t.tasks).toMatchObject([
      { title: 'Design', afterDays: 3, type: 'Visit' },
      { title: 'Build', afterDays: null, waitsFor: [0] },
      { title: 'Order wood', stepOf: 1 },
    ]);
    const made = projectFromTemplate(ctx, t.id, {
      name: 'Jones kitchen',
      startsOn: '2026-07-01',
      ownerId: kim.id,
    });
    const tasks = new Map(projectTasks(ctx, made.id).map((x) => [x.title, x]));
    // 09:00 in New York in summer.
    expect(tasks.get('Design')).toMatchObject({
      dueAt: '2026-07-04T13:00:00.000Z',
      ownerId: kim.id,
    });
    expect(tasks.get('Build')).toMatchObject({ dueAt: null, steps: { total: 1, done: 0 } });
    expect(tasks.get('Build')?.waitsFor.map((w) => w.title)).toEqual(['Design']);
    expect(projectFromTemplate(ctx, t.id, { name: 'Today' }).startsOn).toBe('2026-12-02');

    expect(() => saveProjectTemplate(ctx, { name: 'kitchen', tasks: [{ title: 'A' }] })).toThrow(
      'already',
    );
    const changed = saveProjectTemplate(ctx, { name: 'Kitchen 2', tasks: [{ title: 'A' }] }, t.id);
    expect(changed).toMatchObject({ id: t.id, name: 'Kitchen 2' });
    for (const bad of [
      { title: 'A', waitsFor: [5] },
      { title: 'A', stepOf: 0 },
      { title: 'A', stepOf: 9 },
    ]) {
      expect(() => saveProjectTemplate(ctx, { name: 'B', tasks: [bad] })).toThrow('can');
    }
    deleteProjectTemplate(ctx, t.id);
    expect(listProjectTemplates(ctx)).toEqual([]);
    expect(() => {
      deleteProjectTemplate(ctx, t.id);
    }).toThrow();
  });
});

describe('migration 61', () => {
  it('goes back to exactly the schema before it, keeping the fields that fit', () => {
    const { ctx } = team();
    const schema = () =>
      ctx.db
        .prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
    migrateDown(ctx.db, migrations, 60);
    const before = schema();
    migrateUp(ctx.db, migrations);
    defineCustomField(ctx, { objectType: 'deal', key: 'seats', label: 'Seats', type: 'number' });
    defineCustomField(ctx, { objectType: 'task', key: 'room', label: 'Room', type: 'text' });
    migrateDown(ctx.db, migrations, 60);
    expect(schema()).toEqual(before);
    migrateUp(ctx.db, migrations);
    expect(listCustomFields(ctx, 'deal')).toHaveLength(1);
    expect(listCustomFields(ctx, 'task')).toEqual([]);
  });
});
