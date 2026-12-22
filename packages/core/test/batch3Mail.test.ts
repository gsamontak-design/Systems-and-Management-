import { describe, expect, it } from 'vitest';
import {
  addMailNote,
  assignMail,
  contactTimeline,
  createContact,
  createTemplate,
  createUser,
  createWorkflow,
  discardHeldMail,
  enrollContact,
  eraseContact,
  exportContactData,
  findContactByEmail,
  forgetMailbox,
  getMail,
  hasMailbox,
  isLogMail,
  listAudit,
  listHeldMail,
  listMail,
  listMailboxes,
  listNotifications,
  logAddress,
  logMail,
  mailboxKey,
  markMail,
  mergeContacts,
  neverSaveList,
  ownAddresses,
  receiveEmail,
  registerEmailActions,
  replyToMail,
  saveHeldMail,
  saveMail,
  saveNeverSaveList,
  saveSecret,
  saveSettings,
  saveSignature,
  seenBy,
  senderFor,
  setMailStatus,
  setUserAccess,
  setUserDisabled,
  setWorkflowStatus,
  sendEmail,
  subscribe,
  suppress,
  tick,
  ticketFromMail,
  ticketMessages,
  answerTicket,
  updateMailbox,
  builtInActions,
  type MailToSave,
  type OutgoingEmail,
  type User,
} from '../src/index.js';
import { makeCtx, type TestCtx } from './helpers.js';

const settings = {
  businessName: 'Bloom',
  fromName: 'Bloom Flowers',
  fromEmail: 'hi@bloom.example',
  replyTo: 'office@bloom.example',
  postalAddress: '1 Market St',
};

const secret = (user: string) =>
  JSON.stringify({ smtp: { host: 'x', user, auth: {} }, imap: null, newMailTickets: false });

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, settings);
  const user = (name: string, role: 'owner' | 'staff' = 'staff') =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@team.example`,
      name,
      role,
      password: 'correct horse battery',
    });
  const sam = user('Sam', 'owner');
  const kim = user('Kim');
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann', lastName: 'Lee' });
  return { ctx, sam, kim, ann };
}

const as = (ctx: TestCtx, user: User): TestCtx => ({
  ...ctx,
  actor: { kind: 'user', id: user.id, name: user.name },
});

const mail = (over: Partial<MailToSave> = {}): MailToSave => ({
  messageId: '<m1@mail.example>',
  refs: [],
  from: 'ann@mail.example',
  to: ['hi@bloom.example'],
  cc: [],
  subject: 'Roses',
  text: 'Do you have roses?\n\nOn Mon, Bloom wrote:\n> Hello',
  at: new Date('2026-12-02T10:00:00Z'),
  ...over,
});

function outbox() {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    transport: {
      send: (e: OutgoingEmail) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
      },
    },
  };
}

const saved = (ctx: TestCtx, id: string) =>
  contactTimeline(ctx, id).items.filter((e) => e.type === 'email.saved');

describe('several mailboxes', () => {
  it('keeps the first one as it was, and gives others their own address', () => {
    const { ctx, kim, sam } = setup();
    expect(hasMailbox(ctx)).toBe(false);
    expect(listMailboxes(ctx)).toEqual([]);
    const usual = {
      from: { name: 'Bloom Flowers', address: 'hi@bloom.example' },
      replyTo: 'office@bloom.example',
    };
    expect(senderFor(ctx, settings)).toEqual(usual);
    saveSecret(ctx, mailboxKey('main'), secret('hi@bloom.example'));
    expect(senderFor(ctx, settings, { userId: kim.id })).toEqual(usual);
    expect(listMailboxes(ctx)).toMatchObject([
      { id: 'main', name: 'Main mailbox', email: 'hi@bloom.example', isDefault: true },
    ]);

    saveSecret(ctx, mailboxKey('b2'), secret('kim@bloom.example'));
    saveSecret(ctx, mailboxKey('b3'), secret('weddings@bloom.example'));
    updateMailbox(ctx, 'b2', { name: 'Kim', userId: kim.id });
    updateMailbox(ctx, 'b3', { name: 'Weddings', fromName: 'Bloom Weddings' });
    expect(senderFor(ctx, settings, { userId: kim.id })).toEqual({
      from: { name: 'Kim', address: 'kim@bloom.example' },
      mailbox: 'b2',
    });
    expect(senderFor(ctx, settings, { mailboxId: 'b3', userId: kim.id })).toEqual({
      from: { name: 'Bloom Weddings', address: 'weddings@bloom.example' },
      mailbox: 'b3',
    });
    // In someone's name without a mailbox of their own: their name, the usual address.
    expect(senderFor(ctx, settings, { userId: sam.id, inTheirName: true })).toEqual({
      ...usual,
      from: { name: 'Sam', address: 'hi@bloom.example' },
    });
    expect(() => updateMailbox(ctx, 'b3', { userId: kim.id })).toThrow('already sends from “Kim”');
    expect(() => updateMailbox(ctx, 'b3', { userId: 'nobody' })).toThrow('not on the team');
    expect(() => updateMailbox(ctx, 'nope', {})).toThrow('not connected');

    updateMailbox(ctx, 'b3', { isDefault: true });
    expect(listMailboxes(ctx).filter((m) => m.isDefault)).toMatchObject([{ id: 'b3' }]);
    expect(senderFor(ctx, settings).from.address).toBe('weddings@bloom.example');
    expect(ownAddresses(ctx)).toContain('weddings@bloom.example');
    forgetMailbox(ctx, 'b3');
    expect(senderFor(ctx, settings)).toEqual(usual);
    // Someone who left sends nothing more.
    setUserDisabled(ctx, kim.id, true);
    expect(senderFor(ctx, settings, { userId: kim.id })).toEqual(usual);
  });

  it('sends one-to-one email from the mailbox of whoever writes it, with a working way out', async () => {
    const { ctx, kim, ann } = setup();
    subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'shop' });
    saveSecret(ctx, mailboxKey('main'), secret('hi@bloom.example'));
    saveSecret(ctx, mailboxKey('b2'), secret('kim@bloom.example'));
    updateMailbox(ctx, 'b2', { name: 'Kim', userId: kim.id });
    const t = createTemplate(ctx, { name: 'N', subject: 'Hi', body: 'Hello', kind: 'marketing' });
    const { sent, transport } = outbox();
    await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: t.id,
      sendAs: { userId: kim.id },
    });
    expect(sent[0]).toMatchObject({ mailbox: 'b2', from: { address: 'kim@bloom.example' } });
    expect(sent[0]?.headers['List-Unsubscribe']).toContain('mailto:kim@bloom.example');
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: t.id });
    expect(sent[1]?.mailbox).toBeUndefined();
    expect(sent[1]?.headers['List-Unsubscribe']).toContain('mailto:office@bloom.example');
  });
});

describe('saving email with contacts', () => {
  it('saves received and sent email once, in one conversation, and only with contacts', () => {
    const { ctx, ann } = setup();
    const id = saveMail(ctx, mail(), { sent: false, fresh: true }) ?? '';
    expect(saveMail(ctx, mail(), { sent: false, fresh: true })).toBeNull();
    const answer = mail({
      messageId: '<a1@bloom.example>',
      refs: ['<m1@mail.example>'],
      from: 'hi@bloom.example',
      to: ['ann@mail.example'],
      subject: 'Re: Roses',
      text: 'Yes, 20!',
      at: new Date('2026-12-02T11:00:00Z'),
      attachments: ['list.pdf'],
    });
    expect(getMail(ctx, id).conversation).toMatchObject({ status: 'open', unread: 1 });
    expect(saveMail(ctx, answer, { sent: true, fresh: true })).toBe(id);
    expect(getMail(ctx, id)).toMatchObject({
      conversation: { contactId: ann.id, contactName: 'Ann Lee', unread: 0, preview: 'Yes, 20!' },
      messages: [{ kind: 'in' }, { kind: 'out', attachments: ['list.pdf'] }],
      replyTo: 'ann@mail.example',
    });
    expect(saved(ctx, ann.id).map((e) => e.properties)).toMatchObject([
      { direction: 'out', text: 'Yes, 20!', subject: 'Re: Roses' },
      { direction: 'in', text: 'Do you have roses?' },
    ]);
    // A stranger's, a colleague's, and one that only says it comes from us.
    for (const from of ['stranger@else.example', 'kim@team.example', 'hi@bloom.example']) {
      const other = mail({ messageId: `<${from}>`, from, to: ['ann@mail.example'] });
      expect(saveMail(ctx, other, { sent: false })).toBeNull();
    }
    expect(findContactByEmail(ctx, 'stranger@else.example')).toBeNull();
    expect(
      saveMail(ctx, mail({ messageId: null, at: new Date('nonsense') }), { sent: false }),
    ).not.toBeNull();
  });

  it('does not repeat a reply that is on the timeline, or email SAM sent', () => {
    const { ctx, ann } = setup();
    receiveEmail(ctx, {
      messageId: '<m1@mail.example>',
      from: 'ann@mail.example',
      subject: 'Roses',
      replyTo: [],
      text: 'Hi',
      headers: {},
    });
    expect(saveMail(ctx, mail(), { sent: false, fresh: true })).not.toBeNull();
    expect(saved(ctx, ann.id)).toEqual([]);
    ctx.db
      .prepare(
        "INSERT INTO messages (id, channel, contact_id, to_address, status, created_at) VALUES ('s1', 'email', ?, 'ann@mail.example', 'sent', '2026-12-01T00:00:00.000Z')",
      )
      .run(ann.id);
    const own = mail({ messageId: '<s1@bloom.example>', to: ['ann@mail.example'] });
    expect(saveMail(ctx, own, { sent: true })).toBeNull();
    // An answer from an address SAM doesn't know is still theirs.
    receiveEmail(ctx, {
      messageId: '<m2@work.example>',
      from: 'ann.lee@work.example',
      subject: 'Re: Hi',
      replyTo: ['<s1@bloom.example>'],
      text: 'From work',
      headers: {},
    });
    const work = mail({ messageId: '<m2@work.example>', from: 'ann.lee@work.example' });
    const id = saveMail(ctx, work, { sent: false }) ?? '';
    expect(getMail(ctx, id)).toMatchObject({
      conversation: { contactId: ann.id, status: 'done' },
      replyTo: 'ann.lee@work.example',
    });
  });

  it('never mixes customers, whatever an email says it answers', () => {
    const { ctx } = setup();
    createContact(ctx, { email: 'bob@mail.example' });
    const first = saveMail(ctx, mail(), { sent: false });
    const other = saveMail(
      ctx,
      mail({ messageId: '<b@x>', from: 'bob@mail.example', refs: ['<m1@mail.example>'] }),
      { sent: false },
    );
    expect(other).not.toBeNull();
    expect(other).not.toBe(first);
  });

  it('leaves private addresses alone everywhere, but still honours "unsubscribe"', () => {
    const { ctx, ann } = setup();
    expect(neverSaveList(ctx)).toEqual([]);
    expect(saveNeverSaveList(ctx, ['Mail.example ', 'doctor@clinic.example'])).toEqual([
      'doctor@clinic.example',
      'mail.example',
    ]);
    expect(() => saveNeverSaveList(ctx, ['not an address'])).toThrow('email address or a domain');
    expect(saveMail(ctx, mail(), { sent: false })).toBeNull();
    const came = { messageId: '<p@x>', from: 'ann@mail.example', replyTo: [], headers: {} };
    expect(receiveEmail(ctx, { ...came, subject: 'Hi', text: 'Private' }).action).toBe(
      'unknown_sender',
    );
    expect(contactTimeline(ctx, ann.id).items.some((e) => e.type === 'email.replied')).toBe(false);
    expect(receiveEmail(ctx, { ...came, subject: 'Hi', text: 'unsubscribe' }).action).toBe(
      'unsubscribed',
    );
  });

  it('copes with a Message-ID too long to keep', () => {
    const { ctx, ann } = setup();
    const messageId = `<${'x'.repeat(400)}@mail.example>`;
    const came = { from: 'ann@mail.example', subject: 'Hi', replyTo: [], text: 'x', headers: {} };
    expect(receiveEmail(ctx, { ...came, messageId }).contactId).toBe(ann.id);
    expect(receiveEmail(ctx, { ...came, messageId }).action).toBe('duplicate');
  });

  it('goes along when contacts are merged, copied or erased', () => {
    const { ctx, ann } = setup();
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    const id = saveMail(ctx, mail({ from: 'bob@mail.example', cc: ['ann@mail.example'] }), {
      sent: false,
    });
    const about = exportContactData(ctx, bob.id);
    expect(about.emails).toMatchObject([{ body: expect.stringContaining('roses') as unknown }]);
    expect(eraseContact(ctx, ann.id, 'ann@mail.example')).toEqual({ erased: true });
    expect(getMail(ctx, id ?? '').messages[0]?.cc).toEqual(['erased']);
    const dup = createContact(ctx, { email: 'bobby@mail.example' });
    mergeContacts(ctx, dup.id, bob.id);
    expect(listMail(ctx, { contactId: dup.id }).items).toHaveLength(1);
    eraseContact(ctx, dup.id, 'bobby@mail.example');
    expect(listMail(ctx).items).toEqual([]);
  });
});

describe('the team inbox', () => {
  it('answers in the same thread, from the mailbox it came to', async () => {
    const { ctx, kim, ann } = setup();
    saveSecret(ctx, mailboxKey('main'), secret('hi@bloom.example'));
    saveSecret(ctx, mailboxKey('b3'), secret('weddings@bloom.example'));
    updateMailbox(ctx, 'b3', { name: 'Weddings' });
    saveSignature(ctx, kim.id, 'Kim, florist');
    const id =
      saveMail(ctx, mail({ cc: ['bo@mail.example', 'gone@mail.example'] }), {
        sent: false,
        fresh: true,
        mailboxId: 'b3',
      }) ?? '';
    expect(getMail(ctx, id).others).toEqual(['bo@mail.example', 'gone@mail.example']);
    suppress(ctx, 'email', 'gone@mail.example', 'hard_bounce');
    const { sent, transport } = outbox();
    const c = await replyToMail(as(ctx, kim), transport, id, {
      body: 'Yes **we do**',
      cc: ['bo@mail.example', 'gone@mail.example'],
      done: true,
    });
    expect(c).toMatchObject({ status: 'done', unread: 0, assigneeId: kim.id });
    expect(sent[0]).toMatchObject({
      mailbox: 'b3',
      from: { address: 'weddings@bloom.example' },
      to: 'ann@mail.example',
      cc: ['bo@mail.example'],
      subject: 'Re: Roses',
      headers: { 'In-Reply-To': '<m1@mail.example>', References: '<m1@mail.example>' },
    });
    expect(sent[0]?.text).toContain('Kim, florist');
    expect(saved(ctx, ann.id)[0]?.properties).toMatchObject({ direction: 'out' });
    // Her next answer opens it again.
    const back = mail({
      messageId: '<m2@mail.example>',
      refs: [`<${sent[0]?.messageId ?? ''}@weddings.example>`, '<m1@mail.example>'],
    });
    expect(saveMail(ctx, back, { sent: false, fresh: true })).toBe(id);
    expect(getMail(ctx, id).conversation).toMatchObject({ status: 'open', unread: 1 });
  });

  it('says so when an answer could not be sent, and refuses dead addresses', async () => {
    const { ctx } = setup();
    const id = saveMail(ctx, mail(), { sent: false, fresh: true }) ?? '';
    const broken = { send: () => Promise.reject(new Error('no internet')) };
    await expect(replyToMail(ctx, broken, id, { body: 'Hi' })).rejects.toThrow('no internet');
    expect(getMail(ctx, id).messages[1]).toMatchObject({ kind: 'out', problem: 'no internet' });
    expect(getMail(ctx, id).conversation.unread).toBe(1);
    await expect(replyToMail(ctx, broken, id, { body: ' ' })).rejects.toThrow('write something');
    suppress(ctx, 'email', 'ann@mail.example', 'hard_bounce');
    await expect(replyToMail(ctx, broken, id, { body: 'Hi' })).rejects.toThrow('do-not-send');
  });

  it('writes to where we last wrote when the customer has not written yet', () => {
    const { ctx } = setup();
    const out = mail({ from: 'hi@bloom.example', to: ['x@y.example', 'ann@mail.example'] });
    expect(getMail(ctx, saveMail(ctx, out, { sent: true }) ?? '').replyTo).toBe('ann@mail.example');
  });

  it('has an owner, a state, notes and filters, and tells people', () => {
    const { ctx, sam, kim, ann } = setup();
    const id = saveMail(ctx, mail(), { sent: false, fresh: true }) ?? '';
    const bySam = as(ctx, sam);
    expect(assignMail(bySam, id, kim.id).assigneeId).toBe(kim.id);
    assignMail(bySam, id, kim.id); // the same again tells nobody twice
    addMailNote(bySam, id, 'Can you take this, @Kim?');
    const told = listNotifications(ctx, kim.id).items.map((n) => n.text);
    expect(told).toContain('Sam gave you an email conversation to answer');
    expect(told.some((t) => t.includes('mentioned you about Ann Lee'))).toBe(true);
    expect(listNotifications(ctx, sam.id).items.map((n) => n.type)).not.toContain('mail.assigned');
    expect(() => assignMail(ctx, id, 'nobody')).toThrow('not on the team');
    const found = (o: Parameters<typeof listMail>[1]) => listMail(ctx, o).items.length;
    expect(found({ status: 'open', assignee: kim.id, contactId: ann.id })).toBe(1);
    expect(found({ assignee: 'none' })).toBe(0);
    expect(found({ search: 'ann lee' })).toBe(1);
    expect(found({ search: 'have ROSES' })).toBe(1);
    expect(found({ search: 'tulips' })).toBe(0);
    expect(markMail(ctx, id, true).unread).toBe(0);
    expect(markMail(ctx, id, false).unread).toBe(1);
    expect(setMailStatus(ctx, id, 'done')).toMatchObject({ status: 'done', unread: 0 });
    expect(assignMail(ctx, id, null).assigneeId).toBeNull();
    expect(() => setMailStatus(ctx, 'nope', 'done')).toThrow('not found');
    saveMail(ctx, mail({ messageId: '<n@x>' }), { sent: false });
    expect(listMail(ctx, { limit: 1 })).toMatchObject({ items: [{}], more: true });
  });

  it('becomes a ticket that carries on with the same customer', async () => {
    const { ctx } = setup();
    saveSecret(ctx, mailboxKey('main'), secret('hi@bloom.example'));
    saveSecret(ctx, mailboxKey('b3'), secret('help@bloom.example'));
    const id = saveMail(ctx, mail(), { sent: false, fresh: true, mailboxId: 'b3' }) ?? '';
    addMailNote(ctx, id, 'Look into this');
    const ticket = ticketFromMail(ctx, id, { assignee: 'Kim' });
    expect(ticket).toMatchObject({ subject: 'Roses', channel: 'email', assignee: 'Kim' });
    expect(ticketMessages(ctx, ticket.id).map((m) => [m.kind, m.body])).toEqual([
      ['customer', 'Do you have roses?'],
      ['note', 'Look into this'],
    ]);
    expect(() => ticketFromMail(ctx, id)).toThrow('already a ticket');
    const { sent, transport } = outbox();
    await expect(replyToMail(ctx, transport, id, { body: 'x' })).rejects.toThrow('ticket now');
    await answerTicket(ctx, ticket.id, { body: 'On it' }, { email: transport });
    expect(sent[0]).toMatchObject({
      mailbox: 'b3',
      headers: { 'In-Reply-To': '<m1@mail.example>' },
    });
    ctx.advance(60_000);
    const more = mail({
      messageId: '<m3@x>',
      at: ctx.now(),
      refs: ['<m1@mail.example>'],
      text: 'And tulips?',
    });
    saveMail(ctx, more, { sent: false, fresh: true });
    expect(ticketMessages(ctx, ticket.id).at(-1)?.body).toBe('And tulips?');
    expect(getMail(ctx, id).conversation).toMatchObject({ status: 'done', ticketId: ticket.id });
  });

  it('links to the ticket a support mailbox made of the same email', () => {
    const { ctx } = setup();
    const { ticketId } = receiveEmail(
      ctx,
      {
        messageId: '<m1@mail.example>',
        from: 'ann@mail.example',
        subject: 'Roses',
        replyTo: [],
        text: 'Hi',
        headers: {},
      },
      { newMailTickets: true },
    );
    const id = saveMail(ctx, mail(), { sent: false, fresh: true }) ?? '';
    expect(getMail(ctx, id).conversation).toMatchObject({ ticketId, unread: 0 });
    expect(ticketMessages(ctx, ticketId ?? '')).toHaveLength(1);
  });

  it('shows someone limited only their own customers and what they were given', async () => {
    const { ctx, kim } = setup();
    const theirs = createContact(ctx, { email: 'bob@mail.example', ownerId: kim.id });
    const user = setUserAccess(ctx, kim.id, { sees: 'own', team: null });
    const hidden = saveMail(ctx, mail(), { sent: false }) ?? '';
    saveMail(ctx, mail({ messageId: '<b@x>', from: 'bob@mail.example' }), { sent: false });
    logMail(ctx, mail({ messageId: '<h@x>', from: 'kim@team.example' }), { checked: false });
    const look = () =>
      seenBy(ctx, user, (c) => ({
        ids: listMail(c).items.map((i) => i.contactId),
        held: listHeldMail(c),
      }));
    expect(await look()).toEqual({ ids: [theirs.id], held: [] });
    assignMail(ctx, hidden, kim.id);
    const now = await seenBy(ctx, user, (c) => getMail(c, hidden));
    expect(now.conversation).toMatchObject({ contactId: null, contactName: 'A customer' });
    expect(now.messages).toHaveLength(1);
    const told = await seenBy(ctx, user, (c) => listNotifications(c, kim.id).items);
    expect(told.map((n) => n.type)).toContain('mail.assigned');
  });
});

describe('logging an email from a phone', () => {
  const forward = (over: Partial<MailToSave> = {}) =>
    mail({
      messageId: '<f1@team.example>',
      from: 'kim@team.example',
      to: [logAddress('hi@bloom.example')],
      subject: 'Fwd: Roses',
      text: 'FYI\n\n---------- Forwarded message ---------\nFrom: Ann <ann@mail.example>\nSubject: Roses\nTo: <hi@bloom.example>\n\nTwo bunches please',
      ...over,
    });

  it('only listens to the team', () => {
    const { ctx } = setup();
    const to = ['hi+log@bloom.example'];
    expect(logAddress('hi+x@bloom.example')).toBe('hi+log@bloom.example');
    const is = (from: string, subject: string, delivered: string[]) =>
      isLogMail(ctx, { from, subject, delivered });
    expect(is('kim@team.example', 'Fwd', to)).toBe(true);
    expect(is('kim@team.example', '#log Fwd', [])).toBe(true);
    expect(is('kim@team.example', 'Our #logo', ['hi@bloom.example'])).toBe(false);
    expect(is('ann@mail.example', '#log', to)).toBe(false);
  });

  it('saves a forwarded email on whoever wrote it, and a copied one on whoever got it', () => {
    const { ctx, ann } = setup();
    expect(logMail(ctx, forward(), { checked: true, mailboxId: 'main' })).toBe('saved');
    expect(logMail(ctx, forward(), { checked: true })).toBe('ignored');
    const copy = mail({
      messageId: '<c1@team.example>',
      from: 'kim@team.example',
      to: ['Ann@mail.example'],
      text: 'See you Friday',
    });
    expect(logMail(ctx, copy, { checked: true })).toBe('saved');
    const sentBefore = forward({
      messageId: '<f2@team.example>',
      text: 'From: kim@team.example\nSubject: \nTo: ann@mail.example\n\nOur offer',
    });
    expect(logMail(ctx, sentBefore, { checked: true })).toBe('saved');
    expect(saved(ctx, ann.id).map((e) => [e.properties.direction, e.properties.text])).toEqual([
      ['out', 'Our offer'],
      ['out', 'See you Friday'],
      ['in', 'Two bunches please'],
    ]);
    expect(listMail(ctx, { status: 'open' }).items).toEqual([]);
    expect(getMail(ctx, listMail(ctx).items[0]?.id ?? '').messages[0]?.author).toBe('Kim');
  });

  it('holds what nobody vouched for, and strangers, until a person decides', () => {
    const { ctx, ann } = setup();
    expect(logMail(ctx, forward(), { checked: false })).toBe('held');
    expect(logMail(ctx, forward(), { checked: false })).toBe('ignored');
    expect(saved(ctx, ann.id)).toEqual([]);
    const [held] = listHeldMail(ctx);
    expect(held).toMatchObject({ reason: 'not_checked', contactAddress: 'ann@mail.example' });
    // Found in our own Sent folder after all.
    expect(logMail(ctx, forward(), { checked: true })).toBe('saved');
    expect(listHeldMail(ctx)).toEqual([]);

    const text = 'From: new@mail.example\nSubject: Hi\n\nHello';
    expect(logMail(ctx, forward({ messageId: '<n@x>', text }), { checked: true })).toBe('held');
    expect(findContactByEmail(ctx, 'new@mail.example')).toBeNull();
    const waiting = listHeldMail(ctx)[0];
    expect(waiting).toMatchObject({ reason: 'no_contact', kind: 'in' });
    expect(() => saveHeldMail(ctx, waiting?.id ?? '', 'x')).toThrow('email address');
    const { contactId } = saveHeldMail(ctx, waiting?.id ?? '', 'new@mail.example');
    expect(saved(ctx, contactId)[0]?.properties).toMatchObject({ direction: 'in', text: 'Hello' });
    expect(() => saveHeldMail(ctx, waiting?.id ?? '', 'new@mail.example')).toThrow('not waiting');

    logMail(ctx, forward({ messageId: '<e@x>', text: 'nothing inside' }), { checked: true });
    expect(listHeldMail(ctx)[0]?.contactAddress).toBeNull();
    discardHeldMail(ctx, listHeldMail(ctx)[0]?.id ?? '');
    expect(listHeldMail(ctx)).toEqual([]);
    logMail(ctx, mail({ messageId: '<o@x>', from: 'kim@team.example', to: ['n@o.example'] }), {
      checked: true,
    });
    expect(saveHeldMail(ctx, listHeldMail(ctx)[0]?.id ?? '', 'n@o.example').contactId).not.toBe('');
    saveNeverSaveList(ctx, ['mail.example']);
    expect(logMail(ctx, forward({ messageId: '<z@x>' }), { checked: true })).toBe('ignored');
  });
});

describe("a sequence in a colleague's name", () => {
  it('uses their name, signature and mailbox, copies people in, and keeps every rule', async () => {
    const { ctx, sam, kim, ann } = setup();
    saveSecret(ctx, mailboxKey('main'), secret('hi@bloom.example'));
    saveSecret(ctx, mailboxKey('b2'), secret('kim@bloom.example'));
    updateMailbox(ctx, 'b2', { name: 'Kim', userId: kim.id });
    saveSignature(ctx, kim.id, 'Kim, florist');
    const t = createTemplate(ctx, { name: 'S', subject: 'Hi', body: 'Hello', kind: 'marketing' });
    const { sent, transport } = outbox();
    const registry = registerEmailActions(builtInActions(), transport);
    const wf = createWorkflow(ctx, registry, {
      name: 'Follow up',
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
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const start = (contactId: string) =>
      enrollContact(as(ctx, sam), wf.id, contactId, {
        sendAs: kim.id,
        cc: ['boss@else.example', 'dead@else.example'],
      });
    suppress(ctx, 'email', 'dead@else.example', 'hard_bounce');
    // Not agreed to marketing: nothing goes out, in anyone's name.
    start(ann.id);
    await tick(ctx, registry);
    expect(sent).toEqual([]);
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    subscribe(ctx, bob.id, { channel: 'email', basis: 'consent', source: 'shop' });
    start(bob.id);
    await tick(ctx, registry);
    expect(sent[0]).toMatchObject({
      to: 'bob@mail.example',
      mailbox: 'b2',
      from: { name: 'Kim', address: 'kim@bloom.example' },
      cc: ['boss@else.example'],
    });
    expect(sent[0]?.text).toContain('Kim, florist');
    expect(sent[0]?.headers['List-Unsubscribe']).toContain('mailto:kim@bloom.example');
    expect(sent[1]).toMatchObject({ deliverTo: ['boss@else.example'] });
    expect(listAudit(ctx, { action: 'sequence.started_as' }).items[0]).toMatchObject({
      actorName: 'Sam',
      summary: 'Started “Follow up” in Kim’s name',
    });
    const cat = createContact(ctx, { email: 'cat@mail.example' });
    expect(() => enrollContact(ctx, wf.id, cat.id, { sendAs: 'nobody' })).toThrow(
      'not on the team',
    );
    expect(() => enrollContact(ctx, wf.id, cat.id, { cc: ['x'] })).toThrow();
  });
});
