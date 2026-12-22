import { describe, expect, it } from 'vitest';
import {
  createContact,
  eventsAfter,
  eraseContact,
  findContactByEmail,
  getContact,
  getSubscription,
  listCompanies,
  listContacts,
  listDeals,
  listMoves,
  listPipelines,
  listTasks,
  mergeContacts,
  moveIn,
  recordEvent,
  subscribe,
  suppressionReason,
  undoMove,
  unsubscribe,
  updateContact,
  type Ctx,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const hubspot = [
  {
    name: 'companies.csv',
    csv: `Record ID,Company name,Company Domain Name,Industry,Country/Region,Create Date,Company owner
10,Glassworks,glass.example,Glass,UK,2023-01-05 10:00,Sam
11,,,,,,
`,
  },
  {
    name: 'contacts.csv',
    csv: `Record ID,First Name,Last Name,Email,Phone Number,Lifecycle Stage,Create Date,Associated Company IDs,Company name,Unsubscribed from all email
1,Ann,Lee,ann@glass.example,+14155550123,Sales Qualified Lead,2023-02-01 09:30,10,,
2,Bob,Ray,bob@ray.example,call me,Customer,2023-03-01 09:30,,Rays,true
3,,,,,,2023-03-01 09:30,,,
`,
  },
  {
    name: 'deals.csv',
    csv: `Record ID,Deal Name,Deal Stage,Pipeline,Amount,Currency,Close Date,Create Date,Associated Contact IDs,Associated Company IDs
100,Windows,Closed Won (Shop fitting),Shop fitting,"1,200.50",USD,2023-05-02,2023-04-01,1,10
101,Doors,Offer sent (Shop fitting),Shop fitting,300,USD,,2023-06-01,2;99,
`,
  },
  {
    name: 'notes.csv',
    csv: `Record ID,Note body,Activity date,Associated Contact IDs
500,<p>Wants <b>blue</b> glass &amp; a quote</p>,2023-02-03 12:00,1
501,About nobody,2023-02-03 12:00,77
`,
  },
  {
    name: 'tasks.csv',
    csv: `Record ID,Task Title,Task notes,Due date,Task Status,Create date,Associated Deal IDs
600,Call back,Ask for sizes,2023-04-05 10:00,Completed,2023-04-02 10:00,100
`,
  },
  { name: 'photo.csv', csv: 'a,b\n1,2' },
];
const count = (ctx: Ctx, table: string) =>
  ctx.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
const everything = (ctx: Ctx) =>
  ['contacts', 'companies', 'deals', 'notes', 'tasks', 'pipelines', 'events', 'subscriptions'].map(
    (t) => count(ctx, t),
  );

describe('moving in from HubSpot', () => {
  it('first says what would happen, and changes nothing', () => {
    const ctx = makeCtx();
    const before = everything(ctx);
    const r = moveIn(ctx, { source: 'hubspot', files: hubspot, dryRun: true });
    expect(r).toMatchObject({
      id: null,
      made: { company: 2, contact: 2, deal: 2, note: 1, task: 1 },
      known: 0,
      pipelines: ['Shop fitting'],
      subscribed: 0,
      unsubscribed: 1,
    });
    expect(r.files.map((f) => f.what)).toEqual([
      'companies',
      'contacts',
      'deals',
      'history',
      'history',
      null,
    ]);
    expect(r.files[0]).toMatchObject({ columnsLeft: ['Company owner'], leftOut: 1 });
    expect(r.problems.map((p) => [p.file, p.line])).toEqual([
      ['contacts.csv', 4],
      ['notes.csv', 3],
    ]);
    expect(everything(ctx)).toEqual(before);
    expect(listMoves(ctx)).toEqual([]);
  });

  it('keeps the real dates, starts no automation and signs nobody up', () => {
    const ctx = makeCtx();
    moveIn(ctx, { source: 'hubspot', files: hubspot });
    const ann = findContactByEmail(ctx, 'ann@glass.example');
    const bob = findContactByEmail(ctx, 'bob@ray.example');
    expect(ann).toMatchObject({
      createdAt: '2023-02-01T09:30:00.000Z',
      lifecycleStage: 'sales_qualified',
      source: 'HubSpot',
      phone: '+14155550123',
    });
    expect(bob).toMatchObject({ phone: null, lifecycleStage: 'customer' });
    expect(getSubscription(ctx, ann?.id ?? '', 'email')).toBeNull();
    expect(getSubscription(ctx, bob?.id ?? '', 'email')?.status).toBe('unsubscribed');
    expect(suppressionReason(ctx, 'email', 'bob@ray.example')).toBe('unsubscribed');
    expect(
      listCompanies(ctx)
        .items.map((c) => c.name)
        .sort(),
    ).toEqual(['Glassworks', 'Rays']);
    const deals = listDeals(ctx).items;
    expect(deals.find((d) => d.name === 'Windows')).toMatchObject({
      amountCents: 120050,
      createdAt: '2023-04-01T00:00:00.000Z',
      closedAt: '2023-05-02T00:00:00.000Z',
      contactId: ann?.id,
      companyId: ann?.companyId,
    });
    expect(deals.find((d) => d.name === 'Doors')).toMatchObject({
      closedAt: null,
      contactId: bob?.id,
    });
    expect(
      listPipelines(ctx)
        .find((p) => p.name === 'Shop fitting')
        ?.stages.map((s) => [s.name, s.outcome]),
    ).toEqual([
      ['Offer sent', 'open'],
      ['Closed Won', 'won'],
      ['Closed lost', 'lost'],
    ]);
    expect(ctx.db.prepare('SELECT body, created_at FROM notes').all()).toEqual([
      { body: 'Wants blue glass & a quote', created_at: '2023-02-03T12:00:00.000Z' },
    ]);
    expect(listTasks(ctx, { status: 'done' }).items).toMatchObject([
      { title: 'Call back', completedAt: '2023-04-05T10:00:00.000Z' },
    ]);
    expect(count(ctx, 'events')).toBeGreaterThan(3);
    expect(eventsAfter(ctx, null)).toEqual([]);
  });

  it('adds only what is new when it is done again', () => {
    const ctx = makeCtx();
    moveIn(ctx, { source: 'hubspot', files: hubspot });
    const before = everything(ctx).slice(0, 6);
    // Renamed and given another address in SAM: the other program's id still finds her.
    updateContact(ctx, findContactByEmail(ctx, 'ann@glass.example')?.id ?? '', {
      email: 'ann@new.example',
      firstName: 'Anna',
    });
    // He signed up again since.
    const bob = findContactByEmail(ctx, 'bob@ray.example')?.id ?? '';
    ctx.advance(1000);
    subscribe(ctx, bob, { channel: 'email', basis: 'consent', source: 'form' });
    const again = moveIn(ctx, { source: 'hubspot', files: hubspot });
    expect(again).toMatchObject({
      made: { company: 0, contact: 0, deal: 0, note: 0, task: 0 },
      keptAsIs: 1,
      pipelines: [],
    });
    expect(everything(ctx).slice(0, 6)).toEqual(before);
    expect(getSubscription(ctx, bob, 'email')?.status).toBe('subscribed');
    expect(findContactByEmail(ctx, 'ann@new.example')?.firstName).toBe('Anna');
  });

  it('can be undone, all but what was used since', () => {
    const ctx = makeCtx();
    const known = createContact(ctx, { email: 'ann@glass.example' });
    const before = everything(ctx).slice(0, 6);
    const { id } = moveIn(ctx, { source: 'hubspot', files: hubspot });
    expect(getContact(ctx, known.id)).toMatchObject({ firstName: 'Ann', lastName: 'Lee' });
    ctx.advance(1000);
    updateContact(ctx, known.id, { lastName: 'Leigh' });
    expect(undoMove(ctx, id ?? '')).toEqual({ removed: 7, kept: 0 });
    expect(getContact(ctx, known.id)).toMatchObject({
      firstName: null,
      lastName: 'Leigh',
      phone: null,
    });
    expect(everything(ctx).slice(0, 6)).toEqual(before);
    // The "no" stays.
    expect(suppressionReason(ctx, 'email', 'bob@ray.example')).toBe('unsubscribed');
    expect(() => undoMove(ctx, id ?? '')).toThrow(/undone already/);
    expect(() => undoMove(ctx, 'nope')).toThrow();
    expect(listMoves(ctx)).toMatchObject([{ source: 'hubspot', made: { deal: 2 } }]);

    // And once more, with someone who wrote to the business in between.
    const second = moveIn(ctx, { source: 'hubspot', files: hubspot }).id ?? '';
    const bob = findContactByEmail(ctx, 'bob@ray.example')?.id ?? '';
    recordEvent(ctx, { type: 'email.replied', contactId: bob, source: 'system' });
    expect(undoMove(ctx, second)).toMatchObject({ kept: 2 });
    expect(findContactByEmail(ctx, 'bob@ray.example')?.companyId).not.toBeNull();
    // He is found again, not doubled.
    moveIn(ctx, { source: 'hubspot', files: hubspot });
    expect(listContacts(ctx).items).toHaveLength(2);
  });
});

describe('moving in from Mailchimp', () => {
  const head =
    'Email Address,First Name,Last Name,OPTIN_TIME,CONFIRM_TIME,UNSUB_TIME,CLEAN_TIME,LEID,NOTES,TAGS';
  const files = [
    {
      name: 'subscribed_members_export_1.csv',
      csv: `${head}\nann@x.example,Ann,Lee,2022-01-02 10:00:00,2022-01-02 10:05:00,,,1,Likes tea,"""vip"""\nno@x.example,No,More,2022-01-02 10:00:00,,,,5,,\n`,
    },
    {
      name: 'unsubscribed_members_export_1.csv',
      csv: `${head}\nbob@x.example,Bob,,2022-01-02 10:00:00,,2023-01-02 10:00:00,,2,,\n`,
    },
    {
      name: 'cleaned_members_export_1.csv',
      csv: `${head}\ndead@x.example,,,2022-01-02 10:00:00,,,2023-01-02 10:00:00,3,,\n`,
    },
    { name: 'nonsubscribed_members_export_1.csv', csv: `${head}\ncat@x.example,Cat,,,,,,4,,\n` },
  ];
  it('signs up only who was subscribed there and never said no here', () => {
    const ctx = makeCtx();
    const no = createContact(ctx, { email: 'no@x.example' });
    unsubscribe(ctx, no.id, 'email', 'asked');
    const r = moveIn(ctx, { source: 'mailchimp', files });
    expect(r).toMatchObject({
      subscribed: 1,
      unsubscribed: 1,
      dead: 1,
      made: { contact: 4, note: 1 },
    });
    expect(r.files[0]?.columnsLeft).toEqual(['LEID', 'TAGS']);
    const sub = (email: string) =>
      getSubscription(ctx, findContactByEmail(ctx, email)?.id ?? '', 'email');
    expect(sub('ann@x.example')).toMatchObject({
      status: 'subscribed',
      source: 'Mailchimp export',
      updatedAt: '2022-01-02T10:05:00.000Z',
    });
    expect(sub('no@x.example')?.status).toBe('unsubscribed');
    expect(sub('bob@x.example')).toMatchObject({
      status: 'unsubscribed',
      updatedAt: '2023-01-02T10:00:00.000Z',
    });
    expect(sub('cat@x.example')).toBeNull();
    expect(suppressionReason(ctx, 'email', 'dead@x.example')).toBe('hard_bounce');
    // Undone, a yes it brought is gone too, and nobody can be emailed.
    undoMove(ctx, r.id ?? '');
    expect(findContactByEmail(ctx, 'ann@x.example')).toBeNull();
  });

  it('takes a yes back from someone who was here already', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.example', firstName: 'A', lastName: 'L' });
    const r = moveIn(ctx, { source: 'mailchimp', files });
    expect(getSubscription(ctx, ann.id, 'email')?.status).toBe('subscribed');
    undoMove(ctx, r.id ?? '');
    expect(getSubscription(ctx, ann.id, 'email')).toBeNull();
  });

  it('does not guess when the file has another name', () => {
    const ctx = makeCtx();
    const r = moveIn(ctx, {
      source: 'mailchimp',
      files: [{ name: 'list.csv', csv: files[0]?.csv ?? '' }],
    });
    expect(r).toMatchObject({ subscribed: 0, made: { contact: 2 } });
  });

  it('leaves out people who were erased, also after a merge', () => {
    const ctx = makeCtx();
    moveIn(ctx, { source: 'mailchimp', files });
    const ann = findContactByEmail(ctx, 'ann@x.example')?.id ?? '';
    const keep = createContact(ctx, { email: 'ann@home.example' });
    mergeContacts(ctx, keep.id, ann);
    // Moving again finds the merged record.
    expect(moveIn(ctx, { source: 'mailchimp', files }).made.contact).toBe(0);
    eraseContact(ctx, keep.id, getContact(ctx, keep.id).email ?? '');
    const r = moveIn(ctx, { source: 'mailchimp', files });
    expect(r.made.contact).toBe(0);
    expect(r.problems).toMatchObject([{ message: expect.stringContaining('erased') as string }]);
  });
});

describe('moving in from Salesforce', () => {
  const files = [
    {
      name: 'Account.csv',
      csv: 'Id,IsDeleted,Name,Website,Industry,BillingCountry,CreatedDate\n001A00000000001AAA,0,Acme,https://acme.example,Toys,US,2021-01-01 00:00:00\n001A00000000002AAA,1,Gone,,,,2021-01-01 00:00:00\n',
    },
    {
      name: 'Contact.csv',
      csv: 'Id,IsDeleted,AccountId,FirstName,LastName,Email,Phone,HasOptedOutOfEmail,CreatedDate\n003A00000000001AAA,0,001A00000000001AAA,Ann,Lee,ann@acme.example,,1,2021-02-01 00:00:00\n',
    },
    {
      name: 'Lead.csv',
      csv: 'Id,FirstName,LastName,Company,Email,Status,IsConverted,HasOptedOutOfEmail,CreatedDate\n00QA00000000001AAA,Bo,Ek,Bricks,bo@bricks.example,Open,0,0,2021-02-01 00:00:00\n00QA00000000002AAA,Ann,Lee,Acme,ann@acme.example,Closed,1,0,2021-02-01 00:00:00\n',
    },
    {
      name: 'Opportunity.csv',
      csv: 'Id,AccountId,Name,StageName,Amount,CloseDate,IsClosed,IsWon,CreatedDate\n006A00000000001AAA,001A00000000001AAA,Big one,Signed,5000,2021-05-01,1,1,2021-03-01 00:00:00\n006A00000000002AAA,001A00000000001AAA,Small one,No budget,50,2021-05-01,1,0,2021-03-01 00:00:00\n',
    },
    {
      name: 'Task.csv',
      csv: 'Id,WhoId,WhatId,Subject,Description,Status,IsClosed,ActivityDate,CreatedDate\n00TA00000000001AAA,003A00000000001,006A00000000001AAA,Ring Ann,,Not Started,0,2027-01-05,2021-03-02 00:00:00\n',
    },
    {
      name: 'Note.csv',
      csv: 'Id,ParentId,Title,Body,CreatedDate\n002A00000000001AAA,001A00000000001AAA,Terms,30 days,2021-03-02 00:00:00\n',
    },
  ];
  it('brings accounts, people, leads, opportunities, tasks and notes', () => {
    const ctx = makeCtx();
    const r = moveIn(ctx, { source: 'salesforce', files });
    expect(r).toMatchObject({
      made: { company: 2, contact: 2, deal: 2, note: 1, task: 1 },
      unsubscribed: 1,
      problems: [],
      pipelines: ['Salesforce'],
    });
    const ann = findContactByEmail(ctx, 'ann@acme.example');
    expect(findContactByEmail(ctx, 'bo@bricks.example')?.lifecycleStage).toBe('lead');
    expect(
      listPipelines(ctx)
        .find((p) => p.name === 'Salesforce')
        ?.stages.map((s) => s.outcome),
    ).toEqual(['open', 'won', 'lost']);
    expect(listTasks(ctx, {}).items).toMatchObject([
      { title: 'Ring Ann', contactId: ann?.id, dueAt: '2027-01-05T00:00:00.000Z', status: 'open' },
    ]);
    expect(undoMove(ctx, r.id ?? '')).toEqual({ removed: 8, kept: 0 });
  });

  it('refuses files that are something else', () => {
    const ctx = makeCtx();
    expect(() =>
      moveIn(ctx, { source: 'salesforce', files: [{ name: 'x', csv: 'a\n1' }] }),
    ).toThrow(/None of these files/);
    expect(() =>
      moveIn(ctx, { source: 'hubspot', files: [{ name: 'x.csv', csv: '"a"b\n1' }] }),
    ).toThrow(/x.csv is not a file/);
    expect(() => moveIn(ctx, { source: 'hubspot', files: [] })).toThrow(/at least one file/);
  });
});
