import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  registerEmailActions,
  createContact,
  createTemplate,
  hasMailbox,
  listHeldMail,
  logMail,
  readSecret,
  saveMail,
  saveSettings,
  secretStatus,
  createCtx,
  initWorkspace,
  openWorkspaceDatabase,
  listMailboxes,
  updateMailbox,
  saveSecret,
  setUserAccess,
  subscribe,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import type { MailboxCheck } from '@sam/channels';
import { createBackground } from '../src/connections.js';
import { mayUse } from '../src/limited.js';
import { createPractice, NOT_IN_PRACTICE } from '../src/practice.js';
import { OPERATIONS } from '../src/api.js';
import { owner, teammate } from './kit.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const account = (user: string) => ({ preset: 'gmail', user, password: 'app-password' });
const EMAIL: OutgoingEmail = {
  from: { name: 'Shop', address: 'hi@shop.test' },
  replyTo: 'office@shop.test',
  to: 'ann@example.com',
  subject: 'Hi',
  text: 'Hi',
  html: '<p>Hi</p>',
  headers: {},
  messageId: 'm1',
};

function background(
  check: (user: string, options: Record<string, unknown>) => Partial<MailboxCheck> = () => ({}),
) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Shop',
    fromName: 'Shop',
    fromEmail: 'hi@shop.test',
    postalAddress: '1 High St',
  });
  const sent: { user: string; email: OutgoingEmail }[] = [];
  const closed: string[] = [];
  const problems: string[] = [];
  const bg = createBackground(ctx, {
    model: null,
    onError: (_job, error) => problems.push(String(error)),
    deps: {
      makeSmtp: (config: { user: string }) => ({
        send: (email: OutgoingEmail) => {
          sent.push({ user: config.user, email });
          return Promise.resolve({ providerMessageId: 'p' });
        },
        verify: () => Promise.resolve(),
        close: () => closed.push(config.user),
      }),
      checkMailbox: (_ctx, imap, options) =>
        Promise.resolve().then(() => check(imap.user, options ?? {}) as MailboxCheck),
    },
  });
  return { ctx, bg, sent, closed, problems, c: bg.connections };
}

describe('several mailboxes', () => {
  it('sends each email through its own mailbox, or the default one', async () => {
    const { ctx, bg, sent, closed, c } = background();
    expect(await c.addMailbox(ctx, account('hi@shop.test'), {})).toEqual({
      id: 'main',
      email: 'hi@shop.test',
    });
    const { id } = await c.addMailbox(ctx, account('weddings@shop.test'), {
      name: 'Weddings',
      fromName: 'Shop Weddings',
    });
    await bg.email.send(EMAIL);
    await bg.email.send({ ...EMAIL, mailbox: id });
    expect(sent[0]).toEqual({ user: 'hi@shop.test', email: EMAIL });
    expect(sent[1]).toMatchObject({
      user: 'weddings@shop.test',
      email: { from: { name: 'Shop Weddings', address: 'weddings@shop.test' } },
    });
    expect(sent[1]?.email.replyTo).toBeUndefined();
    expect(c.mailServer(ctx)).toContain('gmail');

    await expect(c.addMailbox(ctx, account('hi@shop.test'), {})).rejects.toThrow('already');
    await expect(c.addMailbox(ctx, account('login-name'), {})).rejects.toThrow('whole email');
    await expect(c.addMailbox(ctx, account('x@shop.test'), { userId: 'nobody' })).rejects.toThrow(
      'not on the team',
    );
    expect(
      c.status(ctx).mailboxes.map((m) => [m.name, m.email, m.isDefault, m.logAddress]),
    ).toEqual([
      ['hi@shop.test', 'hi@shop.test', true, 'hi+log@shop.test'],
      ['Weddings', 'weddings@shop.test', false, 'weddings+log@shop.test'],
    ]);
    expect(secretStatus(ctx).enterAgain).toEqual([]);

    // Without the first one, the other takes over.
    c.setNewMailContacts(ctx, true, id);
    c.removeMailbox(ctx);
    await bg.email.send(EMAIL);
    expect(sent[2]?.email.from.address).toBe('weddings@shop.test');
    expect(c.status(ctx).mailbox).toEqual({ connected: false });
    expect(c.status(ctx).mailboxes).toMatchObject([{ id, isDefault: true, newMailContacts: true }]);
    c.removeMailbox(ctx, id);
    expect(closed).toContain('weddings@shop.test');
    expect(hasMailbox(ctx)).toBe(false);
    bg.stop();
  });

  it('reads every mailbox, also when one of them fails', async () => {
    const asked: Record<string, unknown>[] = [];
    let broken = true;
    const { ctx, bg, problems, c } = background((user, options) => {
      asked.push({ user, ...options });
      if (user === 'hi@shop.test' && broken) throw new Error('Wrong password.');
      return { noSentFolder: true };
    });
    await c.saveMailbox(ctx, account('hi@shop.test'));
    const { id } = await c.addMailbox(ctx, account('kim@shop.test'), {
      name: 'Kim',
      save: { days: 30 },
    });
    await bg.runJob('mailbox');
    expect(asked).toMatchObject([
      { user: 'hi@shop.test' },
      { user: 'kim@shop.test', mailboxId: id, save: { mailboxId: id } },
    ]);
    expect(asked[0]?.save).toBeUndefined();
    expect(problems).toEqual(['Error: Main mailbox: Wrong password.']);
    expect(c.status(ctx).mailboxes.map((m) => m.problem)).toEqual([
      'Wrong password.',
      expect.stringContaining('only received email') as unknown,
    ]);
    broken = false;
    await bg.runJob('mailbox');
    expect(c.status(ctx).jobs.find((j) => j.name === 'mailbox')?.lastError).toBeNull();
    bg.stop();
  });
});

describe('app API: the team inbox', () => {
  const setup = async () => {
    const sent: OutgoingEmail[] = [];
    const email: EmailTransport = {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    const o = await owner({
      channels: { email },
      registry: registerEmailActions(builtInActions(), email),
    });
    saveSettings(o.ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const contact = createContact(o.ctx, { email: 'zoe@mail.example', firstName: 'Zoe' });
    const id =
      saveMail(
        o.ctx,
        {
          messageId: '<z1@x>',
          refs: [],
          from: 'zoe@mail.example',
          to: ['hi@bloom.example'],
          cc: [],
          subject: 'Lilies',
          text: 'Any lilies?',
          at: o.ctx.now(),
        },
        { sent: false, fresh: true },
      ) ?? '';
    return { ...o, sent, contact, id };
  };

  it('answers, notes, hands over, and makes a ticket', async () => {
    const { ok, call, sent, id } = await setup();
    const { user: me } = await ok<{ user: { id: string } }>('me');
    expect(await ok('inbox', { filter: { status: 'open' } })).toMatchObject({
      items: [{ id, unread: 1, contactName: 'Zoe' }],
    });
    await ok('markMail', { id, read: true });
    await ok('addMailNote', { id, text: 'Check the stock' });
    expect(await ok('setMailOwner', { id, userId: me.id })).toMatchObject({ assigneeId: me.id });
    expect(await ok('setMailOwner', { id })).toMatchObject({ assigneeId: null });
    await ok('replyToMail', { id, reply: { body: 'Yes!' } });
    expect(sent[0]).toMatchObject({ to: 'zoe@mail.example', subject: 'Re: Lilies' });
    expect(await ok('setMailStatus', { id, status: 'done' })).toMatchObject({ status: 'done' });
    expect(await ok<{ messages: unknown[] }>('mailConversation', { id })).toMatchObject({
      messages: [{ kind: 'in' }, { kind: 'note' }, { kind: 'out' }],
    });
    expect(await ok('ticketFromMail', { id })).toMatchObject({ subject: 'Lilies' });
    expect((await call('replyToMail', { id, reply: { body: 'x' } })).status).toBe(409);
  });

  it('lets the team decide about held email, and only the owner about mailboxes', async () => {
    const { ctx, ok, base } = await setup();
    const hold = (n: string) =>
      logMail(
        ctx,
        {
          messageId: `<${n}@x>`,
          refs: [],
          from: 'sam@bloom.example',
          to: ['new@mail.example'],
          cc: [],
          subject: '#log Visit',
          text: 'Hi',
          at: ctx.now(),
        },
        { checked: false },
      );
    hold('a');
    hold('b');
    const held = await ok<{ id: string }[]>('heldMail');
    await ok('saveHeldMail', { id: held[0]?.id, email: 'new@mail.example' });
    await ok('discardHeldMail', { id: held[1]?.id });
    expect(listHeldMail(ctx)).toEqual([]);
    expect(await ok('saveNeverSaveMail', { addresses: ['clinic.example'] })).toEqual([
      'clinic.example',
    ]);
    expect(await ok('neverSaveMail')).toEqual(['clinic.example']);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('inbox')).toBe(200);
    for (const op of ['neverSaveMail', 'saveNeverSaveMail', 'addMailbox', 'updateMailbox']) {
      expect(await staff(op, {}), op).toBe(403);
    }
  });

  it("starts a sequence in a colleague's name only for people who may change settings", async () => {
    const { ctx, ok, base, contact } = await setup();
    const staff = await teammate(ctx, base, 'staff');
    const senders = await ok<{ id: string; name: string; address: string }[]>('mailSenders');
    const kim = senders.find((s) => s.name === 'staff')?.id ?? '';
    expect(senders.map((s) => s.address)).toEqual(['hi@bloom.example', 'hi@bloom.example']);
    const { user: me } = await ok<{ user: { id: string } }>('me');
    subscribe(ctx, contact.id, { channel: 'email', basis: 'consent', source: 'shop' });
    const t = createTemplate(ctx, { name: 'T', subject: 'Hi', body: 'Hi', kind: 'marketing' });
    const wf = await ok<{ id: string }>('createWorkflow', {
      name: 'Sequence',
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'send_email',
            params: { templateId: t.id },
            next: null,
          },
        ],
      },
    });
    await ok('setWorkflowStatus', { id: wf.id, status: 'active' });
    const args = { workflowId: wf.id, contactId: contact.id };
    expect(await staff('enroll', { ...args, sendAs: me.id })).toBe(403);
    await ok('enroll', { ...args, sendAs: kim, cc: ['boss@else.example'] });
    expect(
      ctx.db.prepare('SELECT send_as, cc FROM enrollments WHERE contact_id = ?').get(contact.id),
    ).toEqual({ send_as: kim, cc: '["boss@else.example"]' });
  });

  it('keeps people with limits to their own conversations', async () => {
    const { ctx, base, id, call } = await setup();
    const kim = await teammate(ctx, base, 'staff');
    const user = ctx.db
      .prepare("SELECT id FROM users WHERE name = 'staff'")
      .pluck()
      .get() as string;
    const limited = setUserAccess(ctx, user, { sees: 'own', team: null });
    expect(await kim('mailConversation', { id })).toBe(404);
    expect(await kim('replyToMail', { id, reply: { body: 'x' } })).toBe(404);
    expect((await call('setMailOwner', { id, userId: user })).status).toBe(200);
    expect(await kim('mailConversation', { id })).toBe(200);
    expect(await kim('replyToMail', { id, reply: { body: 'Hello' } })).toBe(200);
    expect(await kim('discardHeldMail', { id: 'x' })).toBe(403);
    const op = (name: string) => {
      const found = OPERATIONS[name];
      return found !== undefined && mayUse(limited, name, found);
    };
    expect(op('ticketFromMail')).toBe(true);
    expect(op('saveHeldMail')).toBe(false);
  });
});

it('takes every mailbox out of a practice copy', () => {
  const workspace = initWorkspace(tempDir('mail'), { name: 'Bloom' });
  const ctx = createCtx(openWorkspaceDatabase(workspace));
  for (const id of ['mailbox_account', 'mailbox_account:b2']) {
    saveSecret(ctx, id, JSON.stringify({ smtp: { user: 'real@shop.test' } }));
  }
  updateMailbox(ctx, 'b2', { name: 'Weddings', isDefault: true });
  expect(readSecret(ctx, 'mailbox_account:b2')).toContain('real@shop.test');
  const practice = createPractice({ ctx, workspace, model: null, chatModel: null });
  practice.start();
  const copy = practice.open()?.ctx;
  if (copy === undefined) throw new Error('no copy');
  expect(listMailboxes(copy)).toMatchObject([
    { id: 'main', email: 'practice@sample.invalid', isDefault: true },
  ]);
  expect(copy.db.prepare('SELECT count(*) FROM mailboxes').pluck().get()).toBe(0);
  expect(listMailboxes(ctx)).toHaveLength(2);
  practice.end();
  ctx.db.close();
  for (const op of ['addMailbox', 'updateMailbox', 'removeMailbox', 'saveMailbox']) {
    expect(NOT_IN_PRACTICE.has(op)).toBe(true);
  }
});
