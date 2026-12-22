import { describe, expect, it } from 'vitest';
import {
  addJobPhoto,
  bookSlot,
  availableSlots,
  cancelBooking,
  cancelMajorProblem,
  claimMileage,
  correctMileage,
  createBookingPage,
  createCompany,
  createContact,
  createExpense,
  createFieldJob,
  createInvoice,
  createProject,
  createTask,
  createTicket,
  createUser,
  deleteFieldJob,
  eraseContact,
  exportContactData,
  fieldJobFromBooking,
  finishFieldJob,
  getExpense,
  getFieldJob,
  getMileageRate,
  getTask,
  initWorkspace,
  linkTicket,
  listFieldJobs,
  listFiles,
  listMajorProblems,
  listStatusIncidents,
  majorProblemOf,
  mergeCompanies,
  mergeContacts,
  mergeTickets,
  planVisitOrder,
  projectTimeline,
  reopenFieldJob,
  reviewMajorProblem,
  saveMileageRate,
  saveSettings,
  setMajorLead,
  setPlace,
  setTaskDates,
  setTaskDone,
  setVisitOrder,
  startMajorProblem,
  ticketMessages,
  updateExpense,
  updateFieldJob,
  updateMajorProblem,
  updateTask,
  visitsKm,
} from '../src/index.js';
import { makeCtx, tempDir } from './helpers.js';

const PW = 'correct horse battery';
function team() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'Europe/London',
  });
  const user = (name: string) =>
    createUser(ctx, { email: `${name}@x.com`, name, role: 'owner', password: PW });
  return { ctx, sam: user('Sam'), kim: user('Kim') };
}

describe('a major problem', () => {
  it('has one lead, updates in one place and a look back', () => {
    const { ctx, sam, kim } = team();
    const t = createTicket(ctx, { subject: 'All down', channel: 'manual' });
    const report = createTicket(ctx, { subject: 'Down?', channel: 'email', body: 'x' });
    linkTicket(ctx, report.id, t.id);
    expect(() => startMajorProblem(ctx, report.id, sam.id, 'Sam')).toThrow('Use the main ticket');
    expect(startMajorProblem(ctx, t.id, sam.id, 'Sam')).toMatchObject({
      leadName: 'Sam',
      reports: 1,
      endedAt: null,
    });
    expect(() => startMajorProblem(ctx, t.id, sam.id, 'Sam')).toThrow('already');
    expect(setMajorLead(ctx, t.id, sam.id, 'Sam').leadName).toBe('Sam');
    expect(setMajorLead(ctx, t.id, kim.id, 'Sam').leadName).toBe('Kim');
    updateMajorProblem(ctx, t.id, { message: 'Looking' }, 'Kim');
    expect(listStatusIncidents(ctx)).toEqual([]);
    const pub = { message: 'We know', onStatusPage: true };
    expect(() => updateMajorProblem(ctx, t.id, pub, 'Kim')).toThrow('what to call it');
    updateMajorProblem(ctx, t.id, { ...pub, publicTitle: 'Site down' }, 'Kim');
    expect(() => {
      cancelMajorProblem(ctx, t.id);
    }).toThrow('on your status page already');
    expect(() => updateMajorProblem(ctx, t.id, { message: 'x', over: true }, 'Kim')).toThrow(
      'Say there too',
    );
    const review = { cause: 'Disk', wentWell: 'Fast', changeNext: 'Alarm' };
    expect(() => reviewMajorProblem(ctx, t.id, review, 'Kim')).toThrow('once the problem is over');
    ctx.advance(60_000);
    updateMajorProblem(ctx, t.id, { message: 'Fixed', onStatusPage: true, over: true }, 'Kim');
    expect(listStatusIncidents(ctx)[0]).toMatchObject({ title: 'Site down' });
    expect(listStatusIncidents(ctx)[0]?.resolvedAt).not.toBeNull();
    expect(() => updateMajorProblem(ctx, t.id, { message: 'x' }, 'Kim')).toThrow('is over');
    expect(() => setMajorLead(ctx, t.id, sam.id, 'Sam')).toThrow('is over');
    expect(reviewMajorProblem(ctx, t.id, review, 'Kim')).toMatchObject({
      ...review,
      reviewedBy: 'Kim',
    });
    expect(ticketMessages(ctx, t.id).every((m) => m.kind === 'note')).toBe(true);
  });

  it('can go on the status page only once it is over, be a mistake, and move with a merge', () => {
    const { ctx, sam } = team();
    const [a, b] = ['A', 'B'].map((subject) => createTicket(ctx, { subject, channel: 'manual' }));
    if (!a || !b) throw new Error('no tickets');
    startMajorProblem(ctx, a.id, sam.id, 'Sam');
    updateMajorProblem(
      ctx,
      a.id,
      { message: 'Was down', onStatusPage: true, publicTitle: 'Short break', over: true },
      'Sam',
    );
    expect(listStatusIncidents(ctx)[0]?.resolvedAt).not.toBeNull();
    startMajorProblem(ctx, b.id, sam.id, 'Sam');
    expect(listMajorProblems(ctx).map((m) => m.subject)).toEqual(['B', 'A']);
    cancelMajorProblem(ctx, b.id);
    expect(majorProblemOf(ctx, b.id)).toBeNull();
    expect(() => {
      cancelMajorProblem(ctx, b.id);
    }).toThrow('was not found');
    mergeTickets(ctx, b.id, a.id);
    expect(majorProblemOf(ctx, b.id)?.subject).toBe('B');
    expect(() => startMajorProblem(ctx, a.id, sam.id, 'Sam')).toThrow('merged');
  });
});

describe('visits', () => {
  it('take the customer and address from the ticket, and list by day, person and ticket', () => {
    const { ctx, sam } = team();
    const acme = createCompany(ctx, { name: 'Acme', region: 'Kent', postcode: 'TN1 1AA' });
    const ann = createContact(ctx, {
      firstName: 'Ann',
      phone: '+44 7700 900111',
      companyId: acme.id,
    });
    const t = createTicket(ctx, { subject: 'Boiler', channel: 'phone', contactId: ann.id });
    const j = createFieldJob(ctx, {
      title: 'Fix boiler',
      day: '2026-12-04',
      ticketId: t.id,
      userId: sam.id,
    });
    expect(j).toMatchObject({
      contactName: 'Ann',
      contactPhone: '+447700900111',
      companyName: 'Acme',
      address: 'TN1 1AA, Kent',
      userName: 'Sam',
      minutes: 60,
      place: null,
    });
    const free = createFieldJob(ctx, { title: 'Free', day: '2026-12-05' });
    expect(free).toMatchObject({ address: null, userId: null });
    const listed = (q: object) => listFieldJobs(ctx, q).map((x) => x.title);
    expect(listed({ day: '2026-12-04' })).toEqual(['Fix boiler']);
    expect(listed({ userId: null })).toEqual(['Free']);
    expect(listed({ ticketId: t.id })).toEqual(['Fix boiler']);
    expect(listed({})).toEqual(['Free', 'Fix boiler']);
    expect(
      updateFieldJob(ctx, free.id, { day: '2026-12-04', companyId: acme.id, atTime: '09:30' }),
    ).toMatchObject({ day: '2026-12-04', companyName: 'Acme', atTime: '09:30' });
    expect(listed({ day: '2026-12-04' })).toEqual(['Fix boiler', 'Free']);
    expect(() => updateFieldJob(ctx, free.id, { atTime: '25:00' })).toThrow('a time like 09:30');
    expect(() => updateFieldJob(ctx, free.id, { userId: 'none' })).toThrow('was not found');
    deleteFieldJob(ctx, free.id);
    expect(() => getFieldJob(ctx, free.id)).toThrow('was not found');
  });

  it('are put in a short order in straight lines, keeping agreed times', () => {
    const { ctx } = team();
    const at = (title: string, lng: number | null, atTime: string | null = null) => {
      const c = createContact(ctx, { firstName: title });
      if (lng !== null) setPlace(ctx, { type: 'contact', id: c.id, text: `51, ${String(lng)}` });
      return createFieldJob(ctx, { title, day: '2026-12-04', contactId: c.id, atTime });
    };
    const jobs = [
      at('far', 0.3),
      at('near', 0.1),
      at('lost', null),
      at('mid', 0.2),
      at('nine', 0, '09:00'),
    ];
    const plan = planVisitOrder(
      ctx,
      jobs.map((j) => j.id),
    );
    expect(plan.jobs.map((j) => j.title)).toEqual(['nine', 'near', 'mid', 'far', 'lost']);
    expect(plan.km).toBeLessThan(plan.kmBefore);
    expect(plan.withoutPlace).toBe(1);
    const listed = listFieldJobs(ctx, { day: '2026-12-04' });
    expect(listed.map((j) => j.title)).toEqual(['nine', 'near', 'mid', 'far', 'lost']);
    expect(visitsKm(listed)).toBeCloseTo(plan.km);
    setVisitOrder(ctx, [...jobs.map((j) => j.id)]);
    expect(listFieldJobs(ctx, { day: '2026-12-04' })[0]?.title).toBe('far');
    const other = createFieldJob(ctx, { title: 'later', day: '2026-12-09' });
    expect(() => planVisitOrder(ctx, [other.id, jobs[0]?.id ?? ''])).toThrow('one day at a time');
    updateFieldJob(ctx, other.id, { status: 'cancelled' });
    expect(planVisitOrder(ctx, [other.id])).toMatchObject({ jobs: [], km: 0 });
    expect(() => finishFieldJob(ctx, other.id, { workDone: 'x' })).toThrow('was cancelled');
  });

  it('are signed by the customer, and then can not change until opened again', () => {
    const { ctx } = team();
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com' });
    const j = createFieldJob(ctx, { title: 'Fix', day: '2026-12-04', contactId: ann.id });
    const done = { workDone: 'New valve', signedName: 'Ann', signedDrawing: '1,2 3,4;5,6' };
    expect(() => finishFieldJob(ctx, j.id, { workDone: 'x', signedDrawing: '1,2' })).toThrow(
      'name of who signed',
    );
    expect(() => finishFieldJob(ctx, j.id, { ...done, signedDrawing: '<svg>' })).toThrow(
      'not a drawing',
    );
    expect(() => reopenFieldJob(ctx, j.id)).toThrow('is not done');
    expect(finishFieldJob(ctx, j.id, done)).toMatchObject({ ...done, status: 'done' });
    expect(() => finishFieldJob(ctx, j.id, done)).toThrow('done already');
    expect(() => updateFieldJob(ctx, j.id, { title: 'x' })).toThrow('Open it again');
    expect(reopenFieldJob(ctx, j.id)).toMatchObject({
      status: 'planned',
      workDone: 'New valve',
      signedName: null,
      signedDrawing: null,
    });
    // Without anybody there to sign.
    expect(finishFieldJob(ctx, j.id, { workDone: 'x' }).signedAt).toBeNull();
  });

  it('keep photos with the ticket or customer', () => {
    const { ctx } = team();
    const ws = initWorkspace(tempDir('visits'), { name: 'Shop' });
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { firstName: 'Ann' });
    const t = createTicket(ctx, { subject: 'a', channel: 'phone', contactId: ann.id });
    const photo = { name: 'before.jpg', data: Buffer.from('jpg').toString('base64') };
    const day = '2026-12-04';
    const j = createFieldJob(ctx, { title: 'x', day, ticketId: t.id });
    expect(addJobPhoto(ctx, ws, j.id, photo).photos).toMatchObject([{ name: 'before.jpg' }]);
    expect(listFiles(ctx, 'ticket', t.id)).toHaveLength(1);
    const c = createFieldJob(ctx, { title: 'x', day, contactId: ann.id });
    expect(addJobPhoto(ctx, ws, c.id, photo).photos).toHaveLength(1);
    const co = createFieldJob(ctx, { title: 'x', day, companyId: acme.id });
    expect(addJobPhoto(ctx, ws, co.id, photo).photos).toHaveLength(1);
    const nobody = createFieldJob(ctx, { title: 'x', day });
    expect(() => addJobPhoto(ctx, ws, nobody.id, photo)).toThrow('who the visit is for');
    expect(() => addJobPhoto(ctx, ws, j.id, { ...photo, name: 'a.html' })).toThrow(
      'Choose a photo',
    );
    finishFieldJob(ctx, j.id, { workDone: 'x', signedName: 'Ann' });
    expect(() => addJobPhoto(ctx, ws, j.id, photo)).toThrow('signed this visit');
  });

  it('come from a booking once, at its time where the business is', () => {
    const { ctx } = team();
    const page = createBookingPage(ctx, {
      title: 'Repair',
      durationMinutes: 60,
      location: '5 Hill Road',
    });
    const next = () => availableSlots(ctx, page.id)[0]?.start ?? '';
    const start = next();
    const b = bookSlot(ctx, { page: page.id, start, name: 'Bo', email: 'bo@x.com' });
    const j = fieldJobFromBooking(ctx, b.id);
    expect(j).toMatchObject({
      title: 'Repair: Bo',
      bookingId: b.id,
      minutes: 60,
      address: '5 Hill Road',
    });
    expect(start.startsWith(`${j.day}T${j.atTime ?? ''}`)).toBe(true); // London is on UTC then.
    expect(() => fieldJobFromBooking(ctx, b.id)).toThrow('already');
    const b2 = bookSlot(ctx, { page: page.id, start: next(), name: 'Cy', email: 'cy@x.com' });
    cancelBooking(ctx, b2.id);
    expect(() => fieldJobFromBooking(ctx, b2.id)).toThrow('was cancelled');
  });

  it('move with merges, and lose what is personal when the customer is erased', () => {
    const { ctx } = team();
    const [a, b] = ['A', 'B'].map((name) => createCompany(ctx, { name }));
    const [ann, bo] = ['ann', 'bo'].map((n) => createContact(ctx, { email: `${n}@x.com` }));
    if (!a || !b || !ann || !bo) throw new Error('missing');
    const j = createFieldJob(ctx, {
      title: 'At Ann',
      day: '2026-12-04',
      contactId: ann.id,
      companyId: a.id,
      address: '1 Road',
    });
    finishFieldJob(ctx, j.id, { workDone: 'x', signedName: 'Ann', signedDrawing: '1,1' });
    mergeCompanies(ctx, b.id, a.id);
    mergeContacts(ctx, bo.id, ann.id);
    expect(getFieldJob(ctx, j.id)).toMatchObject({ contactId: bo.id, companyId: b.id });
    expect((exportContactData(ctx, bo.id) as { visits: unknown[] }).visits).toHaveLength(1);
    eraseContact(ctx, bo.id, 'bo@x.com');
    expect(getFieldJob(ctx, j.id)).toMatchObject({
      title: '(erased)',
      address: null,
      workDone: null,
      signedName: null,
      signedDrawing: null,
    });
  });
});

describe('mileage', () => {
  const trip = { from: 'Shop', to: 'Ann', distance: 12.5 };

  it("is an expense at the owner's own rate, which later changes leave alone", () => {
    const { ctx } = team();
    expect(getMileageRate(ctx)).toBeNull();
    expect(() => claimMileage(ctx, trip, 'Sam')).toThrow('Set what you pay');
    saveMileageRate(ctx, { unit: 'mile', rate: 0.455 });
    const e = claimMileage(ctx, { ...trip, spentOn: '2026-12-01', note: 'Boiler' }, 'Sam');
    expect(e).toMatchObject({
      amountCents: 569,
      category: 'Mileage',
      spentOn: '2026-12-01',
      mileage: { distance: 12.5, unit: 'mile', rate: 0.455, from: 'Shop', to: 'Ann', by: 'Sam' },
    });
    saveMileageRate(ctx, {
      unit: 'km',
      rate: 1,
      checkedAt: 'my accountant',
      checkedOn: '2026-12-01',
    });
    expect(getMileageRate(ctx)).toMatchObject({ unit: 'km', checkedOn: '2026-12-01' });
    expect(correctMileage(ctx, e.id, 20)).toMatchObject({ amountCents: 910 });
    expect(updateExpense(ctx, e.id, { note: 'x', amount: 9.1 }).note).toBe('x');
    expect(() => updateExpense(ctx, e.id, { amount: 50 })).toThrow('Correct the distance');
  });

  it('refuses what makes no sense', () => {
    const { ctx } = team();
    expect(() => saveMileageRate(ctx, { unit: 'mile', rate: 0.4555 })).toThrow('decimals');
    expect(() => saveMileageRate(ctx, { unit: 'mile', rate: 1, checkedAt: 'web' })).toThrow(
      'both where and when',
    );
    saveMileageRate(ctx, { unit: 'mile', rate: 0.01 });
    expect(() => claimMileage(ctx, { ...trip, distance: 0.1 }, 'Sam')).toThrow('too short');
    expect(() => claimMileage(ctx, { ...trip, distance: 1.55 }, 'Sam')).toThrow('one decimal');
    const plain = createExpense(ctx, { amount: 5, category: 'Tea' });
    expect(() => correctMileage(ctx, plain.id, 5)).toThrow('is not a journey');
    const e = claimMileage(ctx, { ...trip, distance: 100 }, 'Sam');
    const ann = createContact(ctx, { firstName: 'Ann' });
    const invoice = createInvoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'x', quantity: 1, unitPrice: 1 }],
    });
    ctx.db.prepare('UPDATE expenses SET invoice_id = ? WHERE id = ?').run(invoice.id, e.id);
    expect(() => correctMileage(ctx, e.id, 5)).toThrow('on an invoice');
    expect(getExpense(ctx, plain.id).mileage).toBeNull();
  });
});

describe('the timeline', () => {
  it('shows projects by date, and the tasks of one', () => {
    const { ctx } = team();
    const late = createProject(ctx, { name: 'Late', startsOn: '2026-12-20', dueOn: '2027-01-10' });
    createProject(ctx, { name: 'No dates' });
    createProject(ctx, { name: 'Early', dueOn: '2026-12-10' });
    expect(projectTimeline(ctx).map((b) => b.name)).toEqual(['Early', 'Late', 'No dates']);
    const a = createTask(ctx, { title: 'Design', projectId: late.id });
    const b = createTask(ctx, { title: 'Build', projectId: late.id });
    updateTask(ctx, b.id, { dueAt: '2027-01-05T15:30:00.000Z' });
    setTaskDates(ctx, a.id, { startsOn: '2026-12-21', endsOn: '2026-12-23' });
    const bars = projectTimeline(ctx, late.id);
    expect(bars.map((x) => [x.kind, x.name, x.startsOn, x.endsOn])).toEqual([
      ['project', 'Late', '2026-12-20', '2027-01-10'],
      ['task', 'Design', '2026-12-21', '2026-12-23'],
      ['task', 'Build', null, '2027-01-05'],
    ]);
    setTaskDone(ctx, a.id, true);
    expect(projectTimeline(ctx, late.id)[1]?.done).toBe(true);
  });

  it('keeps the time of day a task is due, also across summer time', () => {
    const { ctx } = team();
    const t = createTask(ctx, { title: 'x', dueAt: '2027-01-05T15:30:00.000Z' });
    const to = (startsOn: string | null, endsOn: string | null) =>
      setTaskDates(ctx, t.id, { startsOn, endsOn }).dueAt;
    expect(to(null, '2027-07-05')).toBe('2027-07-05T14:30:00.000Z');
    expect(to('2027-07-01', '2027-07-05')).toBe('2027-07-05T14:30:00.000Z');
    expect(to('2027-07-01', null)).toBeNull();
    expect(getTask(ctx, t.id).dueAt).toBeNull();
    expect(to(null, '2027-01-05')).toBe('2027-01-05T09:00:00.000Z');
    expect(() => to('2027-01-06', '2027-01-05')).toThrow('before it starts');
  });
});
