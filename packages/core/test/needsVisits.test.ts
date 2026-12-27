import { describe, expect, it } from 'vitest';
import {
  actorFor,
  addDayOff,
  availableSlots,
  blockTime,
  bookSlot,
  builtInActions,
  cancelBooking,
  cancelBookingAndLater,
  createBookingPage,
  createContact,
  createFieldJob,
  createForm,
  createInvoice,
  createProduct,
  createQuote,
  createUser,
  deleteVisitChecklist,
  fieldJobFromBooking,
  finishFieldJob,
  getBooking,
  getFieldJob,
  getInvoice,
  getQuote,
  getWorkWeek,
  initWorkspace,
  addJobPhoto,
  invoiceFromJob,
  jobOfInvoice,
  listBlockedTimes,
  listBookings,
  listDaysOff,
  listFieldJobs,
  listVisitChecklists,
  onMyWay,
  quotePageOf,
  quotePdf,
  readJpeg,
  registerEmailActions,
  removeDayOff,
  repeatBooking,
  rescheduleBooking,
  saveSettings,
  saveVisitChecklist,
  setJobLines,
  setPhoto,
  setWorkWeek,
  tellAboutVisits,
  textInvoice,
  textQuote,
  tickCheck,
  updateFieldJob,
  updateProduct,
  useChecklist,
  whoCovers,
  worksOn,
  unblockTime,
} from '../src/index.js';
import { makeCtx, tempDir } from './helpers.js';

const PW = 'correct horse battery';
const HOUR = 3_600_000;

/** Thursday 3 December 2026, ten in the morning in London. */
function shop() {
  const ctx = makeCtx();
  ctx.advance(10 * HOUR);
  const settings = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'Europe/London',
  };
  saveSettings(ctx, settings);
  const online = () => {
    saveSettings(ctx, { ...settings, publicBaseUrl: 'https://relay.example/s/site/' });
  };
  const user = (name: string) =>
    createUser(ctx, { email: `${name}@x.com`, name, role: 'owner', password: PW });
  const sam = user('Sam');
  const kim = user('Kim');
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.com', phone: '+447700900001' });
  const texts: { to: string; text: string; via: string }[] = [];
  const emails: { to: string; text: string }[] = [];
  const sms = {
    send: (s: { to: string; text: string; via: string }) => {
      texts.push(s);
      return Promise.resolve({ providerMessageId: `t${String(texts.length)}` });
    },
  };
  const email = {
    send: (e: { to: string; text: string }) => {
      emails.push(e);
      return Promise.resolve({ providerMessageId: `e${String(emails.length)}` });
    },
  };
  return { ctx, online, sam, kim, ann, texts, emails, sms, email };
}
const NINE_TO_FIVE = { start: '09:00', end: '17:00' };
const WEEKDAYS = [null, ...Array.from({ length: 5 }, () => NINE_TO_FIVE), null];

describe('a visit from booking to paid', () => {
  it('turns products and time into one invoice', () => {
    const { ctx, ann, kim } = shop();
    const valve = createProduct(ctx, { name: 'Valve', unitPrice: 30, taxPercent: 20 });
    const j = createFieldJob(ctx, {
      title: 'Fix boiler',
      day: '2026-12-04',
      contactId: ann.id,
      userId: kim.id,
    });
    expect(() => invoiceFromJob(ctx, j.id)).toThrow('Finish the visit first');
    finishFieldJob(ctx, j.id, { workDone: 'Fixed' });
    expect(() => invoiceFromJob(ctx, j.id)).toThrow('Add the products');
    setJobLines(ctx, j.id, [
      { productId: valve.id, quantity: 2 },
      { name: 'Time (hours)', quantity: 1.5, unitPrice: 40 },
    ]);
    const inv = invoiceFromJob(ctx, j.id);
    expect(inv).toMatchObject({ contactId: ann.id, totalCents: 2 * 3600 + 6000 });
    expect(jobOfInvoice(ctx, inv.id)).toEqual({ id: j.id, title: 'Fix boiler' });
    expect(() => invoiceFromJob(ctx, j.id)).toThrow('already');
    expect(() => setJobLines(ctx, j.id, [])).toThrow('already');
  });

  it('is invoiced and planned again by automations', async () => {
    const { ctx, ann, email, emails } = shop();
    const registry = registerEmailActions(builtInActions(), email);
    const step = (name: string, params: Record<string, unknown>, key: string) =>
      registry
        .get(name)
        ?.run(
          { ctx, contactId: ann.id, workflowId: 'w', enrollmentId: 'e', stepKey: key },
          registry.get(name)?.params.parse(params),
        );
    expect(await step('invoice_visit', {}, 'a')).toEqual({ invoiceId: null });
    const j = createFieldJob(ctx, { title: 'Fix', day: '2026-12-03', contactId: ann.id });
    setJobLines(ctx, j.id, [{ name: 'Time', quantity: 1, unitPrice: 40 }]);
    finishFieldJob(ctx, j.id, { workDone: 'Fixed' });
    const made = await step('invoice_visit', {}, 'b');
    expect(await step('invoice_visit', {}, 'c')).toEqual(made);
    expect(emails).toHaveLength(1);
    await step('plan_visit', { title: 'Yearly visit to {{firstName}}', inDays: 365 }, 'd');
    expect(listFieldJobs(ctx, { day: '2027-12-03' })[0]?.title).toBe('Yearly visit to Ann');
  });

  it('is only finished once what must be checked is', () => {
    const { ctx, ann } = shop();
    const workspace = initWorkspace(tempDir('checks'), { name: 'Bloom' });
    const list = saveVisitChecklist(ctx, {
      name: 'Boiler service',
      items: [
        { text: 'Pressure', needs: 'reading' },
        { text: 'Flue', needs: 'photo' },
        { text: 'Dusted', required: false },
      ],
    });
    expect(() => saveVisitChecklist(ctx, { name: 'boiler SERVICE', items: list.items })).toThrow(
      'already',
    );
    const j = createFieldJob(ctx, { title: 'Service', day: '2026-12-04', contactId: ann.id });
    useChecklist(ctx, j.id, list.id);
    deleteVisitChecklist(ctx, list.id);
    expect(listVisitChecklists(ctx)).toEqual([]);
    expect(() => finishFieldJob(ctx, j.id, { workDone: 'x' })).toThrow('Pressure');
    expect(() => tickCheck(ctx, j.id, { index: 0, done: true })).toThrow('read off');
    tickCheck(ctx, j.id, { index: 0, done: true, reading: '1.5 bar' });
    expect(() => tickCheck(ctx, j.id, { index: 1, done: true })).toThrow('photo');
    addJobPhoto(ctx, workspace, j.id, {
      name: 'flue.jpg',
      data: Buffer.from([0xff, 0xd8, 0xff, 1]).toString('base64'),
    });
    tickCheck(ctx, j.id, { index: 1, done: true });
    expect(() => tickCheck(ctx, j.id, { index: 9, done: true })).toThrow();
    expect(finishFieldJob(ctx, j.id, { workDone: 'x' }).status).toBe('done');
  });

  it('repeats, and changes or cancels the later ones together', () => {
    const { ctx, kim } = shop();
    const first = createFieldJob(ctx, {
      title: 'Clean',
      day: '2026-12-31',
      userId: kim.id,
      repeat: { unit: 'month', every: 1, until: '2027-04-30' },
    });
    const all = () => listFieldJobs(ctx, {}).filter((j) => j.seriesId === first.seriesId);
    // The last day of the month stays the last day, without sliding.
    expect(
      all()
        .map((j) => j.day)
        .sort(),
    ).toEqual(['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    const second = all().find((j) => j.day === '2027-01-31');
    updateFieldJob(ctx, second?.id ?? '', { title: 'Deep clean' }, { following: true });
    expect(all().filter((j) => j.title === 'Deep clean')).toHaveLength(4);
    updateFieldJob(ctx, second?.id ?? '', { status: 'cancelled' }, { following: true });
    expect(getFieldJob(ctx, first.id).status).toBe('planned');
    expect(all().filter((j) => j.status === 'cancelled')).toHaveLength(4);
  });

  it('tells the customer once per time, and again the day before', async () => {
    const { ctx, ann, sms, email, texts, emails } = shop();
    const j = createFieldJob(ctx, {
      title: 'Fix tap',
      day: '2026-12-08',
      atTime: '09:30',
      contactId: ann.id,
      tellCustomer: true,
    });
    const said = () => texts.length + emails.length;
    expect(await tellAboutVisits(ctx, { email: null, sms: null })).toEqual({ sent: 0, failed: 0 });
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(1);
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(0);
    updateFieldJob(ctx, j.id, { atTime: '11:00' });
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(1);
    ctx.advance(4 * 24 * HOUR);
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(1);
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(0);
    expect(said()).toBe(3);
    expect(JSON.stringify([...texts, ...emails].at(-1))).toContain('11:00');
    // Never at night.
    ctx.advance(13 * HOUR);
    updateFieldJob(ctx, j.id, { day: '2026-12-09' });
    expect((await tellAboutVisits(ctx, { email, sms })).sent).toBe(0);
    await expect(onMyWay(ctx, sms, j.id, 20)).rejects.toThrow('night');
    ctx.advance(12 * HOUR);
    await onMyWay(ctx, sms, j.id, 20);
    expect(texts.at(-1)?.text).toContain('about 20 minutes');
    await expect(onMyWay(ctx, sms, j.id, 0)).rejects.toThrow('minutes');
  });

  it('says why a message did not go, and tries again after a change', async () => {
    const { ctx, ann } = shop();
    const j = createFieldJob(ctx, {
      title: 'Fix tap',
      day: '2026-12-08',
      contactId: ann.id,
      tellCustomer: true,
    });
    const broken = { send: () => Promise.reject(new Error('mailbox full')) };
    expect((await tellAboutVisits(ctx, { email: broken, sms: null })).failed).toBe(1);
    expect(getFieldJob(ctx, j.id).tellError).not.toBeNull();
    expect((await tellAboutVisits(ctx, { email: broken, sms: null })).failed).toBe(0);
    expect(updateFieldJob(ctx, j.id, { atTime: '10:00' }).tellError).toBeNull();
  });
});

describe('working hours', () => {
  it('decide who can be sent and booked', () => {
    const { ctx, kim, sam } = shop();
    const asSam = { ...ctx, actor: actorFor(sam) };
    setWorkWeek(asSam, kim.id, WEEKDAYS);
    expect(getWorkWeek(ctx, kim.id)?.[0]).toBeNull();
    const off = addDayOff(asSam, kim.id, { from: '2026-12-07', until: '2026-12-08' });
    expect(() => addDayOff(asSam, kim.id, { from: '2026-12-08', until: '2026-12-07' })).toThrow();
    expect(worksOn(ctx, kim.id, '2026-12-05')).toBe(false);
    expect(worksOn(ctx, kim.id, '2026-12-07')).toBe(false);
    const visit = (day: string, atTime?: string) =>
      createFieldJob(ctx, {
        title: 'x',
        day,
        userId: kim.id,
        ...(atTime === undefined ? {} : { atTime }),
      });
    expect(() => visit('2026-12-05')).toThrow('Kim does not work');
    expect(() => visit('2026-12-04', '16:30')).toThrow('at that time');
    expect(visit('2026-12-04', '16:00').userId).toBe(kim.id);
    expect(whoCovers(ctx, kim.id, new Date('2026-12-07T10:00:00Z'))).toBeNull();
    removeDayOff(asSam, off.id);
    expect(listDaysOff(ctx, kim.id)).toEqual([]);
    expect(visit('2026-12-07').day).toBe('2026-12-07');
    setWorkWeek(asSam, kim.id, null);
    expect(worksOn(ctx, kim.id, '2026-12-05')).toBe(true);
  });

  it('are for that person or a team manager to change', () => {
    const { ctx, kim } = shop();
    const jo = createUser(ctx, { email: 'jo@x.com', name: 'Jo', role: 'staff', password: PW });
    const asJo = { ...ctx, actor: actorFor(jo) };
    expect(() => setWorkWeek(asJo, kim.id, null)).toThrow();
    expect(setWorkWeek(asJo, jo.id, WEEKDAYS)).toHaveLength(7);
    expect(() => {
      setPhoto(asJo, jo.id, 'data:image/svg+xml;base64,PHN2Zz4=');
    }).toThrow('not a picture');
  });
});

describe('booking someone in particular', () => {
  function page() {
    const s = shop();
    const { ctx, sam, kim } = s;
    setWorkWeek(ctx, kim.id, [null, NINE_TO_FIVE, null, null, null, null, null]);
    const form = createForm(ctx, {
      id: 'about-job',
      name: 'About the job',
      fields: [
        { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
        { key: 'pet', label: 'Any pets?', type: 'text', required: true },
      ],
    });
    const p = createBookingPage(ctx, {
      title: 'Haircut',
      durationMinutes: 60,
      hostIds: [sam.id, kim.id],
      chooseHost: true,
      formId: form.id,
    });
    return { ...s, p };
  }

  it('offers only their times and keeps the answers', () => {
    const { ctx, sam, kim, p } = page();
    const kims = availableSlots(ctx, p.id, { hostId: kim.id });
    expect(kims.length).toBeGreaterThan(0);
    expect(new Set(kims.map((s) => new Date(s.start).getUTCDay()))).toEqual(new Set([1]));
    const at = kims[0]?.start ?? '';
    const book = (
      hostId: string,
      email: string,
      answers: Record<string, string> = { pet: 'Cat' },
    ) => bookSlot(ctx, { page: p.id, start: at, name: 'Ann B', email, hostId, answers });
    expect(() => book('nobody', 'a@x.com')).toThrow();
    const b = book(kim.id, 'a@x.com');
    expect(b).toMatchObject({ hostId: kim.id, answers: { 'Any pets?': 'Cat' } });
    expect(() => book(kim.id, 'b@x.com')).toThrow();
    // The other one is still free then.
    expect(book(sam.id, 'b@x.com').hostId).toBe(sam.id);
    expect(() =>
      createBookingPage(ctx, { title: 'Class', durationMinutes: 60, chooseHost: true }),
    ).toThrow('Choose who');
  });

  it('offers nothing in a time that is blocked, for one person or for everyone', () => {
    const { ctx, kim, p } = page();
    const free = (hostId?: string) => availableSlots(ctx, p.id, hostId ? { hostId } : {}).length;
    const [kims, all] = [free(kim.id), free()];
    const [first] = availableSlots(ctx, p.id, { hostId: kim.id });
    if (first === undefined) throw new Error('no free time');
    const time = {
      start: first.start,
      end: new Date(Date.parse(first.start) + 60_000).toISOString(),
    };
    const one = blockTime(ctx, { ...time, userId: kim.id, note: 'Dentist' });
    expect(one).toMatchObject({ userName: kim.name, note: 'Dentist' });
    expect(free(kim.id)).toBeLessThan(kims);
    expect(free()).toBe(all);
    const every = blockTime(ctx, { ...time, userId: null });
    expect(free()).toBeLessThan(all);
    expect(listBlockedTimes(ctx)).toHaveLength(2);
    unblockTime(ctx, one.id);
    unblockTime(ctx, every.id);
    expect(free(kim.id)).toBe(kims);
    expect(() => blockTime(ctx, { ...time, end: time.start, userId: null })).toThrow('end after');
  });

  it('repeats a booking and cancels the later ones', () => {
    const { ctx, sam, p } = page();
    const [slot] = availableSlots(ctx, p.id, { hostId: sam.id });
    const b = bookSlot(ctx, {
      page: p.id,
      start: slot?.start ?? '',
      name: 'Ann',
      email: 'ann@x.com',
      hostId: sam.id,
      answers: { pet: 'no' },
    });
    const { made, skipped } = repeatBooking(ctx, b.id, {
      unit: 'week',
      every: 1,
      until: '2026-12-24',
    });
    expect(made.length + skipped.length).toBeGreaterThanOrEqual(2);
    expect(made.every((x) => x.hostId === sam.id)).toBe(true);
    expect(cancelBookingAndLater(ctx, b.id)).toBe(made.length + 1);
    expect(listBookings(ctx, { status: 'confirmed' })).toEqual([]);
  });

  it('takes the visit made from it along', () => {
    const { ctx, sam, p } = page();
    const slots = availableSlots(ctx, p.id, { hostId: sam.id });
    const b = bookSlot(ctx, {
      page: p.id,
      start: slots[0]?.start ?? '',
      name: 'Ann',
      email: 'ann@x.com',
      hostId: sam.id,
      answers: { pet: 'no' },
    });
    const v = fieldJobFromBooking(ctx, b.id);
    const later = slots.find((s) => s.start.slice(0, 10) > (slots[0]?.start ?? '').slice(0, 10));
    rescheduleBooking(ctx, b.id, later?.start ?? '');
    expect(getFieldJob(ctx, v.id).day).toBe(getBooking(ctx, b.id).startsAt.slice(0, 10));
    cancelBooking(ctx, b.id, { by: 'team' });
    expect(getFieldJob(ctx, v.id).status).toBe('cancelled');
  });
});

/** The smallest header that says 4 by 2 pixels in three colours. */
const JPEG = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 17, 8, 0, 2, 0, 4, 3, 1, 0x22, 0, 2, 0x11, 1,
  3, 0x11, 1, 0xff, 0xd9,
]).toString('base64')}`;

describe('quotes and invoices', () => {
  it('go by text, with a page to open', async () => {
    const { ctx, online, ann, sms, texts } = shop();
    const lines = [{ name: 'Work', quantity: 1, unitPrice: 50 }];
    const q = createQuote(ctx, { title: 'Garden', contactId: ann.id, lines });
    const inv = createInvoice(ctx, { contactId: ann.id, lines });
    await expect(textQuote(ctx, sms, q.id)).rejects.toThrow('relay');
    await expect(textInvoice(ctx, sms, inv.id)).rejects.toThrow('no online page');
    // Nothing was given a number or a due date for a text that could not go.
    expect(getInvoice(ctx, inv.id).status).toBe('draft');
    online();
    await textQuote(ctx, sms, q.id, 'whatsapp');
    expect(texts[0]).toMatchObject({ via: 'whatsapp', to: '+447700900001' });
    expect(texts[0]?.text).toMatch(/Garden.*\$50\.00.*\/q\//);
    expect(getQuote(ctx, q.id).status).toBe('sent');
  });

  it('show the pictures of the products', () => {
    const { ctx, ann } = shop();
    expect(readJpeg(JPEG)).toMatchObject({ width: 4, height: 2 });
    expect(readJpeg('data:image/jpeg;base64,/9j/AAAA')).toBeNull();
    const p = createProduct(ctx, { name: 'Vase', unitPrice: 20, picture: JPEG });
    const q = createQuote(ctx, {
      title: 'Vases',
      contactId: ann.id,
      lines: [
        { productId: p.id, quantity: 1 },
        { name: 'Delivery', quantity: 1, unitPrice: 5 },
      ],
    });
    expect(quotePageOf(ctx, q).lines.map((l) => l.picture)).toEqual([JPEG, undefined]);
    expect(quotePageOf(ctx, q, { left: 10 }).lines[0]?.picture).toBeUndefined();
    const withIt = quotePdf(ctx, q.id).bytes.toString('latin1');
    expect(withIt).toContain('/Subtype /Image /Width 4 /Height 2');
    updateProduct(ctx, p.id, { picture: null });
    expect(quotePdf(ctx, q.id).bytes.toString('latin1')).not.toContain('/Subtype /Image');
  });
});
