import { describe, expect, it } from 'vitest';
import {
  addDays,
  businessToday,
  cashFlow,
  closePromise,
  createContact,
  createInvoice,
  createTicket,
  createUser,
  findPromises,
  getTask,
  issueInvoice,
  keepPromise,
  listPromises,
  logActivity,
  promiseNote,
  promisesIn,
  recordPayment,
  replyToTicket,
  saveSettings,
  sealClient,
  setTaskDone,
} from '../src/index.js';
import { makeCtx } from './helpers.js';
import { PLAIN, PROMISES } from './uspPromises.messages.js';

const TODAY = '2027-01-06';

it('finds 8 of 10 promises in 100 messages, with at most one false alarm in ten', () => {
  const found = ([by, text]: ['us' | 'them', string]) => promisesIn(text, by, TODAY).length > 0;
  const missed = PROMISES.filter((m) => !found(m)).map((m) => m[1]);
  const wrong = PLAIN.filter(found).map((m) => m[1]);
  expect(PROMISES.length + PLAIN.length).toBe(100);
  expect(missed.length, missed.join('\n')).toBeLessThanOrEqual(PROMISES.length * 0.2);
  const alarms = PROMISES.length - missed.length + wrong.length;
  expect(wrong.length / alarms, wrong.join('\n')).toBeLessThanOrEqual(0.1);
});

it('knows what was promised and for which day', () => {
  const one = (text: string, by: 'us' | 'them' = 'us') => promisesIn(text, by, TODAY)[0];
  expect(one("I'll send the quote tomorrow.")).toMatchObject({
    what: 'quote',
    dueOn: '2027-01-07',
  });
  expect(one("I'll email the photos.")).toMatchObject({ what: 'file', dueOn: null });
  expect(one("I'll pay on Monday.", 'them')).toMatchObject({ what: 'pay', dueOn: '2027-01-11' });
  expect(promisesIn("> I'll send the quote tomorrow.", 'us', TODAY)).toEqual([]);
});

function shop() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', email: 'ann@x.example' });
  const said = (theirs: string, ours: string | null) => {
    ctx.advance(60_000);
    const t = createTicket(ctx, { subject: 'Hi', body: theirs, contactId: ann.id });
    ctx.advance(60_000);
    if (ours !== null) replyToTicket(ctx, t.id, { body: ours });
    return t;
  };
  const invoice = () =>
    issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId: ann.id,
        dueDays: 0,
        lines: [{ name: 'Roses', quantity: 1, unitPrice: 300 }],
      }).id,
    );
  return { ctx, ann, said, invoice, open: () => listPromises(ctx).open };
}

describe('what the business promised', () => {
  it('asks first, makes a task with the day, and closes when it was done', () => {
    const s = shop();
    s.said('Can you call me?', "I'll call you tomorrow about the roses.");
    expect(findPromises(s.ctx)).toBe(1);
    expect(findPromises(s.ctx)).toBe(0);
    const [p] = s.open();
    expect(p).toMatchObject({ by: 'us', what: 'call', status: 'asked', contactName: 'Ann Lee' });
    const yes = keepPromise(s.ctx, p?.id ?? '');
    expect(keepPromise(s.ctx, yes.id)).toEqual(yes);
    const task = getTask(s.ctx, yes.taskId ?? '');
    expect(task.title).toContain('I’ll call'.replace('’', "'"));
    expect(task.dueAt?.slice(0, 10)).toBe(yes.dueOn);
    s.ctx.advance(60_000);
    logActivity(s.ctx, { kind: 'call', contactId: s.ann.id, outcome: 'connected' });
    findPromises(s.ctx);
    expect(s.open()).toEqual([]);
    expect(listPromises(s.ctx).kept[0]?.closedBy).toBe('You called');
    expect(getTask(s.ctx, task.id).status).toBe('done');
  });

  it('closes with its task, by hand, or as no promise at all', () => {
    const s = shop();
    s.said('Hi', "I'll fix the tap on Friday. I'll send the photos tomorrow. We'll deliver it on Monday."); // prettier-ignore
    findPromises(s.ctx);
    const [a, b, c] = s.open();
    const task = keepPromise(s.ctx, a?.id ?? '', '2027-03-01').taskId ?? '';
    expect(getTask(s.ctx, task).dueAt).toContain('2027-03-01');
    setTaskDone(s.ctx, task, true);
    closePromise(s.ctx, b?.id ?? '', false);
    const other = keepPromise(s.ctx, c?.id ?? '');
    closePromise(s.ctx, other.id, true);
    expect(getTask(s.ctx, other.taskId ?? '').status).toBe('done');
    findPromises(s.ctx);
    expect(s.open()).toEqual([]);
    expect(() => {
      closePromise(s.ctx, 'nope', true);
    }).toThrow('not found');
  });
});

describe('what customers promised', () => {
  it('puts the day they pay in the cash forecast, and drafts a friendly note when it passes', () => {
    const s = shop();
    s.invoice();
    s.said("Sorry! I'll pay in 20 days.", null);
    findPromises(s.ctx);
    const [p] = s.open();
    const day = addDays(businessToday(s.ctx), 20);
    expect(p).toMatchObject({ by: 'them', what: 'pay', status: 'open', dueOn: day, late: false });
    const lines = cashFlow(s.ctx).weeks.flatMap((w) => w.lines);
    expect(lines.find((l) => l.cents === 30_000)?.on).toBe(day);
    s.ctx.advance(21 * 86_400_000);
    expect(s.open()[0]?.late).toBe(true);
    const note = promiseNote(s.ctx, p?.id ?? '');
    expect(note).toContain('Hi Ann,');
    expect(note).toContain("“I'll pay in 20 days.”");
    expect(note).toContain('ignore this');
  });

  it('is kept when the money comes, and other promises are only noted after a yes', () => {
    const s = shop();
    const inv = s.invoice();
    s.said("I'll pay on Monday. I'll send you the measurements tomorrow.", null);
    findPromises(s.ctx);
    const asked = s.open().find((p) => p.status === 'asked');
    expect(keepPromise(s.ctx, asked?.id ?? '')).toMatchObject({ status: 'open', taskId: null });
    expect(promiseNote(s.ctx, asked?.id ?? '')).toContain('Did I miss it?');
    s.ctx.advance(60_000);
    recordPayment(s.ctx, inv.id, { amount: 300, method: 'cash' });
    findPromises(s.ctx);
    expect(s.open().map((p) => p.what)).toEqual(['other']);
  });

  it('leaves sealed clients alone', () => {
    const s = shop();
    const me = createUser(s.ctx, { email: 'o@x.example', name: 'O', password: 'a long password', role: 'owner' }); // prettier-ignore
    sealClient(s.ctx, me, { kind: 'contact', recordId: s.ann.id });
    s.said("I'll pay on Monday.", null);
    expect(findPromises(s.ctx)).toBe(0);
  });
});
