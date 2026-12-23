import { describe, expect, it } from 'vitest';
import {
  archiveRecord,
  askForReport,
  checkNumbers,
  createContact,
  createDashboard,
  createRecord,
  createUser,
  defineCustomField,
  defineObject,
  deleteReport,
  listNotifications,
  numberAlerts,
  recordEvent,
  reportFields,
  reportTable,
  reportValues,
  runDashboard,
  runReport,
  saveReport,
  saveRole,
  saveSettings,
  seenByNow,
  setAiStopped,
  setNumberAlerts,
  updateUser,
  type AiMessage,
  type ChatModel,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
    postalAddress: '1 High St, Leeds',
    fromName: 'Sam',
    fromEmail: 'hi@bloom.example',
  });
  const owner = createUser(ctx, {
    email: 's@x.example',
    name: 'Sam',
    password: 'long enough 1',
    role: 'owner',
  });
  defineObject(ctx, {
    key: 'vehicle',
    label: 'Vehicle',
    plural: 'Vehicles',
    fields: [
      { key: 'make', label: 'Make', type: 'select', options: ['Ford', 'Kia'] },
      { key: 'weight', label: 'Weight', type: 'number' },
      { key: 'electric', label: 'Electric', type: 'boolean' },
      { key: 'mot', label: 'MOT due', type: 'date' },
    ],
  });
  const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee' });
  createRecord(ctx, 'vehicle', {
    name: 'Van 1',
    contactId: ann.id,
    values: { make: 'Ford', weight: 1200.5, electric: false, mot: '2027-01-10' },
  });
  createRecord(ctx, 'vehicle', {
    name: 'Van 2',
    contactId: ann.id,
    values: { make: 'Ford', weight: 1000, electric: true, mot: '2027-02-10' },
  });
  createRecord(ctx, 'vehicle', { name: 'Car', values: {} });
  const old = createRecord(ctx, 'vehicle', { name: 'Old', values: { make: 'Kia', weight: 9000 } });
  archiveRecord(ctx, old.id);
  defineCustomField(ctx, {
    objectType: 'contact',
    key: 'shoe',
    label: 'Shoe size',
    type: 'number',
  });
  defineCustomField(ctx, {
    objectType: 'contact',
    key: 'club',
    label: 'Club',
    type: 'select',
    options: ['Gold', 'Silver'],
  });
  createContact(ctx, { firstName: 'Bo', custom: { shoe: 42, club: 'Gold' } });
  createContact(ctx, { firstName: 'Cy', custom: { shoe: 39, club: 'Silver' } });
  return { ctx, owner };
}

const rows = (r: { rows: { key: string; text: string }[] }) =>
  Object.fromEntries(r.rows.map((x) => [x.key, x.text]));

describe('471: reports on your own records and fields', () => {
  it('counts, adds up and groups by the fields the business made', () => {
    const { ctx } = setup();
    const by = (definition: object) => runReport(ctx, { object: 'custom:vehicle', ...definition });
    const make = by({ groupBy: 'custom.make' });
    expect(make.title).toBe('Number of Vehicles by Make');
    expect(rows(make)).toEqual({ Ford: '2', 'not filled in': '1' });
    expect(reportTable(make).head).toEqual(['Make', 'Result']);
    const weight = by({ measure: 'sum', field: 'custom.weight', groupBy: 'contact' });
    expect(weight.title).toBe('Total Weight of Vehicles by contact');
    expect(rows(weight)).toEqual({ 'Ann Lee': '2,200.5' });
    // Nobody filled in the third one, so it does not count as a zero.
    expect(by({ measure: 'average', field: 'custom.weight' }).totalText).toBe('1,100.25');
    expect(rows(by({ groupBy: 'custom.electric' }))).toEqual({
      no: '1',
      yes: '1',
      'not filled in': '1',
    });
    expect(by({ groupBy: 'custom.mot' }).rows.map((r) => r.key)).toEqual([
      '2027-01',
      '2027-02',
      'no date',
    ]);
    expect(by({ where: { 'custom.make': 'Ford' } }).total).toBe(2);

    expect(rows(runReport(ctx, { object: 'contacts', groupBy: 'custom.club' }))).toEqual({
      Gold: '1',
      Silver: '1',
      'not filled in': '1',
    });
    expect(
      runReport(ctx, { object: 'contacts', measure: 'average', field: 'custom.shoe' }).totalText,
    ).toBe('40.5');

    expect(reportFields(ctx)['custom:vehicle']).toMatchObject({
      name: 'Vehicles',
      sumFields: ['custom.weight'],
      labels: { 'custom.make': 'Make', 'custom.mot': 'MOT due (month)' },
    });
    expect(reportValues(ctx, 'custom:vehicle', 'custom.make')).toEqual(['Ford', 'not filled in']);
    expect(() => reportValues(ctx, 'contacts', 'x; DROP')).toThrow('there is no');
    expect(() => runReport(ctx, { object: 'custom:boat' })).toThrow('not there any more');
    expect(() => runReport(ctx, { object: "custom:x' OR 1" })).toThrow('use one of');
    expect(() => by({ groupBy: "custom.x')" })).toThrow("can't be grouped by");
  });

  it('leaves out what a person may not see, and one broken report does not spoil a dashboard', () => {
    const { ctx } = setup();
    const kim = createUser(ctx, {
      email: 'k@x.example',
      name: 'Kim',
      password: 'long enough 2',
      role: 'staff',
    });
    const role = saveRole(ctx, {
      name: 'Partly',
      permissions: ['write'],
      sees: 'own',
      hiddenFields: ['contact.custom.shoe'],
    });
    const limited = updateUser(ctx, kim.id, { role: role.id });
    createContact(ctx, { firstName: 'Mine', ownerId: kim.id, custom: { shoe: 40, club: 'Gold' } });
    const shoe = saveReport(ctx, {
      name: 'Shoes',
      definition: { object: 'contacts', measure: 'average', field: 'custom.shoe' },
    });
    const club = saveReport(ctx, {
      name: 'Clubs',
      definition: { object: 'contacts', groupBy: 'custom.club' },
    });
    const board = createDashboard(ctx, { name: 'All', reportIds: [shoe.id, club.id] });
    seenByNow(ctx, limited, (c) => {
      expect(reportFields(c).contacts?.sumFields).toEqual([]);
      expect(reportFields(c).contacts?.groupBy).toContain('custom.club');
      const { reports } = runDashboard(c, board.id);
      expect(reports[0]?.problem).toContain('you may not see');
      expect(reports[1]?.problem).toBeUndefined();
      expect(rows(reports[1] ?? { rows: [] })).toEqual({ Gold: '1' });
      expect(
        runReport(c, { object: 'custom:vehicle', groupBy: 'contact' }).rows,
      ).not.toContainEqual(expect.objectContaining({ key: 'Ann Lee' }));
    });
    expect(runDashboard(ctx, board.id).reports.every((r) => r.problem === undefined)).toBe(true);
    deleteReport(ctx, shoe.id);
  });
});

function modelOf(answer: unknown) {
  const seen: AiMessage[][] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      seen.push(messages);
      return Promise.resolve({
        content: typeof answer === 'string' ? answer : JSON.stringify(answer),
      } as never);
    },
  };
  return { model, seen };
}
const said = (x: object) => ({
  about: 'contacts',
  measure: 'count',
  field: '',
  groupBy: '',
  period: 'all_time',
  compare: false,
  only: [],
  missing: '',
  ...x,
});

describe('472: a report asked for in words', () => {
  it('uses only choices that exist, and says what it left out', async () => {
    const { ctx } = setup();
    const { model, seen } = modelOf(
      said({
        about: 'custom:vehicle',
        measure: 'average',
        field: 'Weight',
        groupBy: 'custom.make (Make)',
        period: 'this_year',
        compare: true,
        only: [
          { field: 'make', value: 'ford' },
          { field: 'custom.make', value: 'Tesla' },
          { field: '', value: 'x' },
        ],
        missing: 'the weather',
      }),
    );
    const r = await askForReport(ctx, model, 'Average weight, card 4111 1111 1111 1111');
    expect(r.definition).toEqual({
      object: 'custom:vehicle',
      period: 'this_year',
      measure: 'average',
      field: 'custom.weight',
      groupBy: 'custom.make',
      where: { 'custom.make': 'Ford' },
      compare: true,
    });
    expect(r.leftOut).toHaveLength(3);
    expect(r.leftOut).toContain('the weather');
    expect(JSON.stringify(seen)).not.toContain('4111 1111');
    expect(runReport(ctx, r.definition).totalText).toBe('1,100.25');
  });

  it('copes with a wrong or empty answer', async () => {
    const { ctx } = setup();
    const odd = await askForReport(
      ctx,
      modelOf(
        said({ measure: 'sum', field: 'salary', groupBy: 'mood', period: 'x', compare: true }),
      ).model,
      'What do they earn by mood?',
    );
    // The only number contacts have is the shoe size: not what was asked, so it says so.
    expect(odd.definition).toEqual({ object: 'contacts', period: 'all_time' });
    expect(odd.leftOut).toHaveLength(2);
    for (const bad of ['nonsense', said({ about: 'staff' })]) {
      await expect(askForReport(ctx, modelOf(bad).model, 'How many staff?')).rejects.toThrow(
        'did not understand',
      );
    }
    setAiStopped(ctx, true);
    await expect(askForReport(ctx, modelOf(said({})).model, 'How many?')).rejects.toThrow();
  });
});

describe('475: a warning when a number is unusual', () => {
  const forms = (ctx: ReturnType<typeof makeCtx>, n: number, daysAgo: number) => {
    for (let i = 0; i < n; i++) {
      recordEvent(ctx, {
        type: 'form.submitted',
        anonymousId: 'visitor',
        source: 'system',
        occurredAt: new Date(ctx.now().getTime() - daysAgo * DAY).toISOString(),
        properties: {},
      });
    }
  };

  it('compares with the same weekday, says it once, and stays quiet otherwise', () => {
    const { ctx, owner } = setup();
    const kim = createUser(ctx, {
      email: 'k@x.example',
      name: 'Kim',
      password: 'long enough 2',
      role: 'staff',
    });
    // Three days in: nothing to compare yet.
    forms(ctx, 12, 3);
    ctx.advance(9 * 3_600_000);
    expect(checkNumbers(ctx)).toBe(0);
    // Yesterday's weekday has 12 a week, the other days hardly any.
    for (let week = 1; week <= 8; week++) forms(ctx, 12, week * 7);
    ctx.advance(DAY); // "Yesterday" is now that weekday, with nothing on it.
    expect(checkNumbers(ctx)).toBe(1);
    expect(checkNumbers(ctx)).toBe(0); // Once a day.
    expect(numberAlerts(ctx)).toEqual({
      on: true,
      alerts: [
        {
          label: 'Forms filled in',
          day: '2026-12-03',
          direction: 'down',
          text: '0',
          usualText: '12',
        },
      ],
    });
    const news = listNotifications(ctx, owner.id).items.filter((n) => n.type === 'number.unusual');
    expect(news.map((n) => n.text)).toEqual([
      'Forms filled in dropped on 2026-12-03: 0. That weekday usually has about 12',
    ]);
    expect(listNotifications(ctx, kim.id).items.some((n) => n.type === 'number.unusual')).toBe(
      false,
    );
    // A quiet weekday stays quiet, and a week later it does say so again.
    ctx.advance(DAY);
    expect(checkNumbers(ctx)).toBe(0);
    ctx.advance(6 * DAY);
    expect(checkNumbers(ctx)).toBe(1);
    setNumberAlerts(ctx, false);
    ctx.advance(7 * DAY);
    expect(checkNumbers(ctx)).toBe(0);
    expect(numberAlerts(ctx).on).toBe(false);
  });

  it('looks from six in the morning in the business’s own time', () => {
    const { ctx } = setup();
    for (let week = 1; week <= 8; week++) forms(ctx, 12, week * 7 + 1);
    ctx.advance(5 * 3_600_000);
    expect(checkNumbers(ctx)).toBe(0);
    ctx.advance(3_600_000);
    expect(checkNumbers(ctx)).toBe(1);
  });
});
