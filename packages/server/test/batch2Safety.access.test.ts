import { describe, expect, it } from 'vitest';
import {
  addNote,
  builtInActions,
  queueChange,
  type User,
  createCompany,
  createContact,
  createDeal,
  createTask,
  createTicket,
  createUser,
  defineCustomField,
  saveRole,
  updateUser,
  type RoleInput,
  ensureDefaultPipeline,
  setUserAccess,
  type Ctx,
} from '@sam/core';
import { OPERATIONS } from '../src/api.js';
import { owner, type Answer } from './kit.js';

const PASSWORD = 'correct horse battery';
const HIDDEN = 'Zebedee';

/** Signs someone in and returns how they call the app. */
async function signIn(base: string, email: string) {
  let cookie = '';
  const call = async (op: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) as Answer['body'] };
    } catch {
      return { status: res.status, body: { result: text } };
    }
  };
  await call('login', { email, password: PASSWORD });
  return call;
}

function person(ctx: Ctx, name: string, role = 'staff') {
  return createUser(ctx, {
    email: `${name.toLowerCase()}@bloom.example`,
    name,
    role,
    password: PASSWORD,
  });
}

/** Ann sees only her own; Zebedee and everything of his is Bob's. */
async function setup(sees: 'own' | 'team' = 'own') {
  const o = await owner();
  const { ctx } = o;
  const ann = person(ctx, 'Ann');
  const bob = person(ctx, 'Bob');
  setUserAccess(ctx, ann.id, { sees, team: sees === 'team' ? 'North' : null });
  if (sees === 'team') setUserAccess(ctx, bob.id, { sees: null, team: 'North' });
  const mine = createContact(ctx, { firstName: 'Mina', email: 'mina@x.example', ownerId: ann.id });
  const company = createCompany(ctx, { name: `${HIDDEN} Ltd`, ownerId: bob.id });
  const his = createContact(ctx, {
    firstName: HIDDEN,
    email: 'zebedee@x.example',
    ownerId: bob.id,
    companyId: company.id,
  });
  const stage = ensureDefaultPipeline(ctx).stages[0]?.id ?? '';
  const hisDeal = createDeal(ctx, {
    name: `${HIDDEN} deal`,
    stageId: stage,
    contactId: his.id,
    ownerId: bob.id,
    amount: 7777,
  });
  const myDeal = createDeal(ctx, {
    name: 'My deal',
    stageId: stage,
    contactId: his.id,
    ownerId: ann.id,
    amount: 1234,
  });
  const hisTicket = createTicket(ctx, { subject: `${HIDDEN} ticket`, contactId: his.id });
  const hisTask = createTask(ctx, { title: `${HIDDEN} task`, contactId: his.id });
  const hisNote = addNote(ctx, { body: `${HIDDEN} note`, contactId: his.id });
  const call = await signIn(o.base, 'ann@bloom.example');
  const ownerCall = await signIn(o.base, 'sam@bloom.example');
  return {
    ...o,
    ann,
    bob,
    mine,
    his,
    company,
    hisDeal,
    myDeal,
    hisTicket,
    hisTask,
    hisNote,
    call,
    ownerCall,
  };
}

describe('656: people see only their own records', () => {
  it('no reading operation gives anything away, whatever it is asked', async () => {
    const s = await setup();
    const ids = [s.his.id, s.company.id, s.hisDeal.id, s.hisTicket.id, s.hisTask.id, s.hisNote.id];
    const shows = (r: Answer) => {
      const text = JSON.stringify(r.body);
      return r.status === 200 && (text.includes(HIDDEN) || ids.some((id) => text.includes(id)));
    };
    const problems: string[] = [];
    const revealing = new Set<string>();
    for (const [name, op] of Object.entries(OPERATIONS)) {
      if (op.reads !== true || name === 'aiWarm') continue;
      const tries: Record<string, unknown>[] = [
        {},
        { search: HIDDEN, text: HIDDEN, query: HIDDEN, q: HIDDEN, limit: 200 },
        ...ids.map((id) => ({ id })),
        ...ids.map((id) => ({ contactId: id })),
        { dealId: s.hisDeal.id },
        ...[s.his.id, s.hisDeal.id].map((id) => ({
          type: 'contact',
          recordType: 'contact',
          recordId: id,
          id,
        })),
      ];
      for (const args of tries) {
        // The owner first: only what shows something to them can give something away.
        const real = await s.ownerCall(name, args);
        if (shows(real)) revealing.add(name);
        else if (Object.keys(args).length > 0) continue;
        const r = await s.call(name, args);
        const text = JSON.stringify(r.body);
        if (r.status === 500 && real.status !== 500) problems.push(`${name} broke: ${text}`);
        if (text.includes('hidden from you')) problems.push(`${name}: ${text}`);
        if (shows(r)) problems.push(`${name} ${JSON.stringify(args)}: ${text.slice(0, 300)}`);
      }
    }
    // The test would prove nothing if the owner saw nothing either.
    expect(revealing.size).toBeGreaterThan(18);
    expect([...new Set(problems)]).toEqual([]);
  }, 300_000);

  it('counts, reports, exports and filters use only their part', async () => {
    const s = await setup();
    const mine = await s.call('previewFilter', { filter: { all: [] } });
    const report = async (call: typeof s.call) =>
      JSON.stringify(
        (await call('report', { definition: { object: 'deals', measure: 'sum', field: 'amount' } }))
          .body,
      );
    expect(await report(s.call)).toContain('1234');
    expect(await report(s.call)).not.toBe(await report(s.ownerCall));
    expect(JSON.stringify(mine.body)).not.toContain(HIDDEN);
    const file = await s.call('exportReport', {
      definition: { object: 'deals', groupBy: 'ownerId' },
      format: 'csv',
    });
    expect(JSON.stringify(file.body)).not.toContain(HIDDEN);
    const list = await s.call('contacts', { limit: 200 });
    expect((list.body.result as { items: { id: string }[] }).items.map((c) => c.id)).toEqual([
      s.mine.id,
    ]);
  });

  it('a record they see never names one they don’t, and saving it keeps the link', async () => {
    const s = await setup();
    const deal = (await s.call('deal', { id: s.myDeal.id })).body.result as Record<string, unknown>;
    expect(deal).toMatchObject({ name: 'My deal', contactId: null });
    const saved = await s.call('updateDeal', {
      id: s.myDeal.id,
      patch: { name: 'My better deal', contactId: null },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.result).toMatchObject({ name: 'My better deal', contactId: null });
    const real = (await s.ownerCall('deal', { id: s.myDeal.id })).body.result;
    expect(real).toMatchObject({ name: 'My better deal', contactId: s.his.id });
  });

  it('refuses changes to hidden records, by id, by link and in lists', async () => {
    const s = await setup();
    const refused: [string, Record<string, unknown>][] = [
      ['updateContact', { id: s.his.id, patch: { firstName: 'X' } }],
      ['updateDeal', { id: s.hisDeal.id, patch: { ownerId: s.ann.id } }],
      ['updateDeal', { id: s.myDeal.id, patch: { companyId: s.company.id } }],
      ['createTask', { task: { title: 'x', contactId: s.his.id } }],
      ['addNote', { note: { body: 'x', contactId: s.his.id } }],
      ['updateNote', { id: s.hisNote.id, patch: { body: 'x' } }],
      ['deleteTask', { id: s.hisTask.id }],
      ['replyToTicket', { id: s.hisTicket.id, body: 'x', kind: 'note' }],
      ['addDealContact', { dealId: s.myDeal.id, contactId: s.his.id }],
    ];
    for (const [op, args] of refused) {
      const r = await s.call(op, args);
      expect([op, r.status, r.body.error?.code]).toEqual([op, 404, 'NOT_FOUND']);
      expect(JSON.stringify(r.body)).not.toContain(HIDDEN);
    }
    for (const op of ['bulkContacts', 'importContacts', 'mergeContacts', 'sendCampaign']) {
      expect((await s.call(op, {})).body.error?.code).toBe('FORBIDDEN');
    }
    // Settings and automations reach everything, so they go too.
    expect((await s.call('backups')).status).toBe(403);
    const taken = await s.call('createContact', { contact: { email: 'zebedee@x.example' } });
    expect(taken.body.error?.code).toBe('CONFLICT');
    expect(JSON.stringify(taken.body)).not.toContain(s.his.id);
  });

  it('what they add is theirs; what they hand over is gone from their lists', async () => {
    const s = await setup();
    const c = (await s.call('createContact', { contact: { firstName: 'New' } })).body.result as {
      id: string;
      ownerId: string;
    };
    expect(c.ownerId).toBe(s.ann.id);
    expect((await s.call('contact', { id: c.id })).status).toBe(200);
    const t = (await s.call('createTicket', { ticket: { subject: 'Hi', contactId: c.id } })).body
      .result as { assignee: string };
    expect(t.assignee).toBe('Ann');
    const given = await s.call('updateContact', { id: c.id, patch: { ownerId: s.bob.id } });
    expect(given).toMatchObject({ status: 200, body: { result: null } });
    expect((await s.call('contact', { id: c.id })).status).toBe(404);
  });

  it('a team sees each other’s records', async () => {
    const s = await setup('team');
    expect((await s.call('contact', { id: s.his.id })).status).toBe(200);
    expect((await s.call('ticket', { id: s.hisTicket.id })).status).toBe(200);
    setUserAccess(s.ctx, s.bob.id, { sees: null, team: 'South' });
    expect((await s.call('contact', { id: s.his.id })).status).toBe(404);
  });

  it('the AI can’t be used to get round it', async () => {
    const s = await setup();
    for (const args of [
      { tool: 'update_contact', args: { contact: 'zebedee@x.example', phone: '1' } },
      { tool: 'add_note', args: { contact: HIDDEN, text: 'x' } },
      { tool: 'complete_task', args: { task: `${HIDDEN} task` } },
      { tool: 'create_task', args: { title: `Call ${HIDDEN}` } },
      { tool: 'nonsense', args: {} },
    ]) {
      const r = await s.call('applyChanges', { changes: [args] });
      expect([args.tool, r.status]).not.toEqual([args.tool, 200]);
      expect(JSON.stringify(r.body)).not.toContain(s.his.id);
    }
    const ok = await s.call('applyChanges', {
      changes: [{ tool: 'add_note', args: { contact: 'Mina', text: 'Likes tulips' } }],
    });
    expect(ok.status).toBe(200);
  });

  it('changes an outside AI asked for are theirs to approve only when asked in their name', async () => {
    const s = await setup();
    const queue = (user: User, args: object) =>
      queueChange(s.ctx, builtInActions(), {
        tool: 'add_note',
        args,
        requestedBy: 'Claude',
        user,
      });
    const mine = queue(s.ann, { contact: 'mina@x.example', text: 'Likes tulips' });
    const his = queue(s.bob, { contact: 'zebedee@x.example', text: 'Secret' });
    // Asked while Ann could still see him, so it is checked again when she says yes.
    const old = queue(s.ann, { contact: 'zebedee@x.example', text: 'Old' });
    expect((await s.call('decideChange', { id: his.id, approve: true })).status).toBe(404);
    expect((await s.call('decideChange', { id: old.id, approve: true })).status).toBe(404);
    expect((await s.call('decideChange', { id: old.id, approve: false })).status).toBe(200);
    const ok = await s.call('decideChange', { id: mine.id, approve: true });
    expect(ok.body.result).toMatchObject({ status: 'applied' });
  });

  it('nobody can limit an owner, and people who see everything notice nothing', async () => {
    const s = await setup();
    const boss = s.ctx.db.prepare("SELECT id FROM users WHERE role = 'owner'").pluck().get();
    expect(() => setUserAccess(s.ctx, String(boss), { sees: 'own', team: null })).toThrow(
      'always see everything',
    );
    const bob = await signIn(s.base, 'bob@bloom.example');
    expect((await bob('contact', { id: s.mine.id })).status).toBe(200);
  });
});

describe('661: the team screen', () => {
  it('makes, gives and deletes a role, for the owner only', async () => {
    const s = await setup();
    const role = { name: 'Temp', permissions: ['write'], sees: 'own', hiddenFields: [] };
    const made = (await s.ownerCall('saveRole', { role })).body.result as { id: string };
    const list = (await s.ownerCall('roles')).body.result as { roles: object[]; fields: object[] };
    expect(list.roles).toHaveLength(3);
    const access = await s.ownerCall('setUserAccess', {
      id: s.bob.id,
      access: { sees: 'team', team: 'North' },
    });
    expect(access.body.result).toMatchObject({ team: 'North', sees: 'team' });
    expect((await s.ownerCall('deleteRole', { id: made.id })).status).toBe(200);
    for (const op of ['roles', 'saveRole', 'deleteRole', 'setUserAccess']) {
      expect((await s.call(op, { id: s.ann.id })).status).toBe(403);
    }
  });
});

describe('661 and 666: roles of your own, and hidden fields', () => {
  async function withRole(input: Partial<RoleInput>) {
    const s = await setup();
    defineCustomField(s.ctx, {
      objectType: 'contact',
      key: 'salary',
      label: 'Salary',
      type: 'number',
    });
    defineCustomField(s.ctx, {
      objectType: 'contact',
      key: 'double',
      label: 'Double',
      type: 'number',
      formula: '{salary} * 2',
    });
    const c = createContact(s.ctx, {
      firstName: 'Paid',
      email: 'paid@x.example',
      custom: { salary: 54321 },
    });
    addNote(s.ctx, { body: 'Secretnote', contactId: c.id });
    const role = saveRole(s.ctx, {
      name: 'Helper',
      permissions: ['write'],
      sees: 'all',
      hiddenFields: [],
      ...input,
    });
    updateUser(s.ctx, s.bob.id, { role: role.id });
    return { ...s, c, role, bobCall: await signIn(s.base, 'bob@bloom.example') };
  }

  it('hides a field everywhere: records, lists, filters, history, notes and what comes from it', async () => {
    const s = await withRole({ hiddenFields: ['contact.custom.salary', 'notes', 'deal.amount'] });
    const secrets = ['54321', '108642', 'Secretnote', '7777', '123400', 'Salary'];
    expect(JSON.stringify((await s.ownerCall('contact', { id: s.c.id })).body)).toContain('108642');
    for (const [name, op] of Object.entries(OPERATIONS)) {
      if (op.reads !== true || name === 'aiWarm') continue;
      for (const args of [
        {},
        { id: s.c.id },
        { contactId: s.c.id },
        { id: s.hisDeal.id },
        { dealId: s.hisDeal.id },
        { text: 'Secretnote', search: '54321' },
        { type: 'contact', id: s.c.id },
        { objectType: 'contact' },
        { recordType: 'contact', recordId: s.c.id },
      ]) {
        const text = JSON.stringify((await s.bobCall(name, args)).body);
        expect([name, args, secrets.filter((x) => text.includes(x))]).toEqual([name, args, []]);
      }
    }
    const use = (op: string, args: Record<string, unknown>) =>
      s.bobCall(op, args).then((r) => [op, r.status]);
    expect(await use('updateContact', { id: s.c.id, patch: { custom: { salary: 1 } } })).toEqual([
      'updateContact',
      403,
    ]);
    expect(await use('updateDeal', { id: s.hisDeal.id, patch: { amount: 1 } })).toEqual([
      'updateDeal',
      403,
    ]);
    expect(await use('addNote', { note: { body: 'x', contactId: s.c.id } })).toEqual([
      'addNote',
      403,
    ]);
    expect(
      await use('sendEmail', { contactId: s.c.id, subject: 'x', body: '{{custom.salary}}' }),
    ).toEqual(['sendEmail', 403]);
    // A form that shows it blank saves the rest and leaves it alone.
    expect(
      await use('updateContact', {
        id: s.c.id,
        patch: { firstName: 'Pat', custom: { salary: '' } },
      }),
    ).toEqual(['updateContact', 200]);
    expect((await s.ownerCall('contact', { id: s.c.id })).body.result).toMatchObject({
      contact: { firstName: 'Pat', custom: { salary: 54321, double: 108642 } },
    });
  }, 300_000);

  it('gives exactly what was ticked, and no more', async () => {
    const s = await withRole({ permissions: ['write'] });
    const me = (await s.bobCall('me')).body.result as {
      operations: string[];
      user: { roleName: string };
    };
    expect(me.user.roleName).toBe('Helper');
    expect(me.operations).toContain('createContact');
    for (const op of [
      'archiveContact',
      'sendQuote',
      'sendCampaign',
      'replyToChat',
      'saveSettings',
      'createUser',
    ]) {
      expect(me.operations).not.toContain(op);
      expect((await s.bobCall(op, {})).status).not.toBe(200);
    }
    expect((await s.bobCall('sendQuote', { id: 'x' })).body.error?.message).toContain('Helper');
    saveRole(
      s.ctx,
      { name: 'Helper', permissions: ['write', 'send'], sees: 'all', hiddenFields: [] },
      s.role.id,
    );
    expect(((await s.bobCall('me')).body.result as typeof me).operations).toContain('sendQuote');
  });
});
