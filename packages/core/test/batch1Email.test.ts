import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import {
  addressMistake,
  checkAddress,
  checkAddresses,
  correctAddress,
} from '../src/channels/addressCheck.js';
import {
  addTemplateFile,
  MAX_TEMPLATE_FILES_BYTES,
  removeTemplateFile,
  templateFileRemover,
  templateFiles,
} from '../src/channels/attachments.js';
import {
  allowEmailAgain,
  sendBlocker,
  subscribe,
  suppress,
  suppressErased,
  suppressionReason,
  unsubscribe,
} from '../src/channels/consent.js';
import {
  composeEmail,
  listMessages,
  sendEmail,
  type EmailTransport,
  type OutgoingEmail,
} from '../src/channels/email.js';
import { receiveEmail, type IncomingEmail } from '../src/channels/replies.js';
import { checkSender } from '../src/channels/senderCheck.js';
import { getSignature, saveSignature } from '../src/channels/signature.js';
import { createTemplate, deleteTemplate, getTemplate } from '../src/channels/templates.js';
import { initWorkspace, openWorkspaceDatabase } from '../src/config/workspace.js';
import {
  addContactEmail,
  contactEmails,
  labelContactEmail,
  MAX_OTHER_EMAILS,
  removeContactEmail,
  setMainEmail,
  setMarketingEmail,
} from '../src/crm/contactEmails.js';
import {
  createContact,
  findContactByEmail,
  getContact,
  listContacts,
  updateContact,
} from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { findDuplicateContacts, mergeContacts } from '../src/crm/duplicates.js';
import { attachFile } from '../src/crm/files.js';
import { recordHistory } from '../src/crm/history.js';
import { importContacts } from '../src/crm/import.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import { searchRecords } from '../src/crm/search.js';
import { createHandPickedList, addToList } from '../src/crm/segments.js';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { contactTimeline } from '../src/events/events.js';
import { createForm } from '../src/forms/forms.js';
import { requestOptIn, sendOptInEmails } from '../src/forms/optIn.js';
import { answerTicket } from '../src/service/ticketChannels.js';
import { createTicket, listTickets } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { actorFor, createFirstOwner } from '../src/team/users.js';
import type { Dns } from '../src/util/dns.js';
import { ActionRegistry } from '../src/workflows/actions.js';
import { makeCtx, tempDir, type TestCtx } from './helpers.js';

const b64 = (text: string) => Buffer.from(text).toString('base64');

function setup(ctx: Ctx = makeCtx()) {
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
    publicBaseUrl: 'https://go.bloom.example',
  });
  const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@work.example' });
  subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'form' });
  const hello = createTemplate(ctx, {
    name: 'Hello',
    kind: 'transactional',
    subject: 'Hello',
    body: 'See [our site](https://bloom.example).',
  });
  const offer = createTemplate(ctx, {
    name: 'Offer',
    kind: 'marketing',
    subject: 'Offer',
    body: 'See [our site](https://bloom.example).',
  });
  const sent: OutgoingEmail[] = [];
  const transport: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p' });
    },
  };
  return { ctx, ann, hello, offer, sent, transport };
}

/** A workspace on disk, for files. */
function onDisk() {
  const ws = initWorkspace(tempDir('emails'), { name: 'Shop' });
  const base = makeCtx();
  const ctx: Ctx = { ...base, db: openWorkspaceDatabase(ws) };
  return { ws, stored: () => readdirSync(join(ws.root, 'files')).length, ...setup(ctx) };
}

const mail = (over: Partial<IncomingEmail>): IncomingEmail => ({
  messageId: '<m@x>',
  from: 'ann@work.example',
  subject: 'Hello',
  replyTo: [],
  text: 'Hi there',
  headers: {},
  ...over,
});

describe('migration 57', () => {
  it('goes down to the exact schema before it, and up again', () => {
    const db = openDatabase(':memory:');
    const before = migrations.filter((m) => m.version < 57);
    migrateUp(db, before);
    const shape = () =>
      db.prepare('SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name').all();
    const was = shape();
    const upTo = migrations.filter((m) => m.version <= 57);
    migrateUp(db, upTo);
    expect(shape()).not.toEqual(was);
    migrateDown(db, upTo, 56);
    expect(shape()).toEqual(was);
    migrateUp(db, upTo);
  });
});

describe('copies of an email (CC and BCC)', () => {
  it('sends the person their own tracked email and the others an untracked one', async () => {
    const { ctx, ann, hello, sent, transport } = setup();
    const message = await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: hello.id,
      cc: ['Boss@bloom.example', 'boss@bloom.example', 'ann@work.example'],
      bcc: ['secret@bloom.example', 'boss@bloom.example'],
    });
    expect(message).toMatchObject({
      status: 'sent',
      cc: ['boss@bloom.example'],
      bcc: ['secret@bloom.example'],
    });
    const [own, copy] = sent;
    expect(sent).toHaveLength(2);
    expect(own).toMatchObject({ deliverTo: ['ann@work.example'], cc: ['boss@bloom.example'] });
    expect(own?.html).toContain('go.bloom.example');
    expect(copy).toMatchObject({
      to: 'ann@work.example',
      deliverTo: ['boss@bloom.example', 'secret@bloom.example'],
      messageId: own?.messageId,
    });
    expect(copy?.html).not.toContain('go.bloom.example');
    // The hidden person is only named to the mail server, never in the email or its record.
    for (const e of sent) {
      expect(JSON.stringify({ ...e, deliverTo: [] })).not.toContain('secret@');
    }
    expect(JSON.stringify(contactTimeline(ctx, ann.id).items)).not.toContain('secret@');
    expect(JSON.stringify(exportContactData(ctx, ann.id))).not.toContain('secret@');
  });

  it('gives a copied marketing email no way to unsubscribe the person', async () => {
    const { ctx, ann, offer, sent, transport } = setup();
    await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: offer.id,
      cc: ['boss@bloom.example'],
    });
    expect(sent[0]?.headers['List-Unsubscribe']).toBeDefined();
    expect(sent[1]?.headers['List-Unsubscribe']).toBeUndefined();
    expect(sent[1]?.text).toContain('This is a copy of an email to ann@work.example.');
    expect(sent[1]?.text.toLowerCase()).not.toContain('unsubscribe');
  });

  it('leaves out people who must not be emailed, and refuses bad input', async () => {
    const { ctx, ann, hello, sent, transport } = setup();
    suppress(ctx, 'email', 'gone@bloom.example', 'hard_bounce');
    suppress(ctx, 'email', 'quiet@bloom.example', 'unsubscribed');
    const send = (cc: string[], bcc: string[] = []) =>
      sendEmail(ctx, transport, { contactId: ann.id, templateId: hello.id, cc, bcc });
    const m = await send(['gone@bloom.example', 'quiet@bloom.example']);
    expect(m.cc).toEqual(['quiet@bloom.example']);
    expect(m.statusReason).toContain('gone@bloom.example got no copy');
    await expect(send(['nope'])).rejects.toThrow('copy address');
    const many = (n: number, at: string) =>
      Array.from({ length: n }, (_, i) => `p${String(i)}@${at}`);
    await expect(send(many(6, 'a.example'), many(6, 'b.example'))).rejects.toThrow('at most 10');
    expect(sent).toHaveLength(2);
  });

  it('keeps the email as sent when only the copies fail', async () => {
    const { ctx, ann, hello } = setup();
    let n = 0;
    const flaky: EmailTransport = {
      send: () =>
        ++n === 1
          ? Promise.resolve({ providerMessageId: 'p' })
          : Promise.reject(new Error('mailbox full')),
    };
    const m = await sendEmail(ctx, flaky, {
      contactId: ann.id,
      templateId: hello.id,
      cc: ['boss@bloom.example'],
    });
    expect(m.status).toBe('sent');
    expect(m.statusReason).toBe('The copies could not be sent: mailbox full');
  });

  it('never takes an answer from a copied person for the customer’s', async () => {
    const { ctx, ann, offer, transport } = setup();
    const bo = createContact(ctx, { email: 'bo@bloom.example' });
    const m = await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: offer.id,
      cc: ['bo@bloom.example'],
      bcc: ['secret@bloom.example'],
    });
    const replyTo = [`<${m.id}@bloom.example>`];
    const before = contactTimeline(ctx, ann.id).items.length;
    const on = { newMailTickets: true };
    expect(
      receiveEmail(ctx, mail({ from: 'secret@bloom.example', replyTo, text: 'unsubscribe' }), on),
    ).toEqual({ action: 'unknown_sender', contactId: null });
    expect(findContactByEmail(ctx, 'secret@bloom.example')).toBeNull();
    expect(
      receiveEmail(ctx, mail({ from: 'bo@bloom.example', messageId: '<2@x>', replyTo }), on),
    ).toEqual({ action: 'replied', contactId: bo.id });
    expect(listTickets(ctx).items).toHaveLength(0);
    // Their dead mailbox isn't the customer's either.
    receiveEmail(
      ctx,
      mail({
        from: 'mailer-daemon@bloom.example',
        messageId: '<3@x>',
        replyTo,
        text: 'Final-Recipient: rfc822; secret@bloom.example\nStatus: 5.1.1',
      }),
    );
    expect(contactTimeline(ctx, ann.id).items).toHaveLength(before);
    expect(sendBlocker(ctx, ann.id, 'email', 'marketing')).toBeNull();
  });

  it('copies a colleague on an automation’s email', async () => {
    const { ctx, ann, hello, sent, transport } = setup();
    const registry = registerEmailActions(new ActionRegistry(), transport);
    const action = registry.get('send_email');
    await action?.run({ ctx, contactId: ann.id, stepKey: 's1' } as never, {
      templateId: hello.id,
      copyTo: ['boss@bloom.example'],
    });
    expect(sent.map((e) => e.deliverTo)).toEqual([['ann@work.example'], ['boss@bloom.example']]);
  });
});

describe('files on emails', () => {
  it('sends a saved email’s files and the ones picked from the person', async () => {
    const { ws, stored, ctx, ann, hello, sent, transport } = onDisk();
    addTemplateFile(ctx, ws, { templateId: hello.id, name: '../Menu.pdf', data: b64('menu') });
    const file = attachFile(ctx, ws, {
      recordType: 'contact',
      recordId: ann.id,
      name: 'quote.txt',
      data: b64('quote'),
    });
    const m = await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: hello.id,
      fileIds: [file.id, file.id],
      workspace: ws,
    });
    expect(m.attachments).toEqual([templateFiles(ctx, hello.id)[0]?.name, 'quote.txt']);
    expect(sent[0]?.attachments?.map((a) => a.content.toString())).toEqual(['menu', 'quote']);
    // Someone else's file, or no files folder, is refused before anything is sent.
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const toBo = { contactId: bo.id, templateId: hello.id };
    await expect(
      sendEmail(ctx, transport, { ...toBo, fileIds: [file.id], workspace: ws }),
    ).rejects.toThrow("this person's own files");
    await expect(sendEmail(ctx, transport, toBo)).rejects.toThrow('from the SAM app');
    expect(sent).toHaveLength(1);

    expect(stored()).toBe(2);
    const [first] = templateFiles(ctx, hello.id);
    expect(removeTemplateFile(ctx, ws, first?.id ?? '')).toEqual([]);
    expect(() => removeTemplateFile(ctx, ws, 'nope')).toThrow('not found');
    addTemplateFile(ctx, ws, { templateId: hello.id, name: 'b.txt', data: b64('b') });
    const remove = templateFileRemover(ctx, ws, hello.id);
    deleteTemplate(ctx, hello.id);
    remove();
    expect(stored()).toBe(1);
    templateFileRemover(ctx, undefined, 'x')();
  });

  it('has clear size limits, and a changed email needs its approval again', async () => {
    const { ws, ctx, ann, offer, hello, transport } = onDisk();
    const before = getTemplate(ctx, offer.id).updatedAt;
    (ctx as TestCtx).advance(1000);
    addTemplateFile(ctx, ws, { templateId: offer.id, name: 'a.txt', data: b64('a') });
    expect(getTemplate(ctx, offer.id).updatedAt).not.toBe(before);
    const big = Buffer.alloc(MAX_TEMPLATE_FILES_BYTES).toString('base64');
    expect(() =>
      addTemplateFile(ctx, ws, { templateId: offer.id, name: 'big', data: big }),
    ).toThrow('5 MB together');
    expect(() => addTemplateFile(ctx, ws, { templateId: offer.id, name: 'x', data: '=' })).toThrow(
      'empty',
    );
    const ids = [1, 2].map(
      (n) =>
        attachFile(ctx, ws, {
          recordType: 'contact',
          recordId: ann.id,
          name: `${String(n)}.bin`,
          data: Buffer.alloc(8 * 1024 * 1024).toString('base64'),
        }).id,
    );
    await expect(
      sendEmail(ctx, transport, {
        contactId: ann.id,
        templateId: hello.id,
        fileIds: ids,
        workspace: ws,
      }),
    ).rejects.toThrow('larger than 15 MB together');
  });
});

describe('several addresses for one person', () => {
  it('adds, labels, promotes and removes', () => {
    const { ctx, ann } = setup();
    addContactEmail(ctx, ann.id, { email: ' Ann@Home.example ', label: 'home' });
    labelContactEmail(ctx, ann.id, 'ann@work.example', 'work');
    expect(contactEmails(ctx, ann.id)).toEqual([
      { address: 'ann@work.example', label: 'work', main: true, marketing: true },
      { address: 'ann@home.example', label: 'home', main: false, marketing: false },
    ]);
    expect(setMainEmail(ctx, ann.id, 'ann@home.example')).toEqual([
      { address: 'ann@home.example', label: 'home', main: true, marketing: true },
      { address: 'ann@work.example', label: 'work', main: false, marketing: false },
    ]);
    labelContactEmail(ctx, ann.id, 'ann@work.example', 'other');
    // Without the main one, the next takes over; the last one can go too.
    expect(removeContactEmail(ctx, ann.id, 'ann@home.example')).toMatchObject([
      { address: 'ann@work.example', label: 'other', main: true },
    ]);
    expect(removeContactEmail(ctx, ann.id, 'ann@work.example')).toEqual([]);
    expect(addContactEmail(ctx, ann.id, { email: 'new@x.example', label: 'work' })).toMatchObject([
      { address: 'new@x.example', label: 'work', main: true },
    ]);
    const fields = recordHistory(ctx, { type: 'contact', id: ann.id }).items.map((c) => c.label);
    expect(fields).toContain('Other emails');
    expect(fields).toContain('Email');
  });

  it('keeps every address on one person only', () => {
    const { ctx, ann } = setup();
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const add = (email: string) => addContactEmail(ctx, ann.id, { email, label: 'home' });
    add('ann@home.example');
    expect(() => add('ann@home.example')).toThrow('already have');
    expect(() => add('bo@mail.example')).toThrow('already exists');
    expect(() => add('nope')).toThrow('not a full email');
    expect(() => createContact(ctx, { email: 'ann@home.example' })).toThrow('already exists');
    expect(() => updateContact(ctx, bo.id, { email: 'ann@home.example' })).toThrow(
      'already exists',
    );
    expect(() => setMainEmail(ctx, bo.id, 'ann@home.example')).toThrow('no such address');
    suppressErased(ctx, 'email', 'erased@mail.example');
    expect(() => add('erased@mail.example')).toThrow('erased');
    for (let i = 1; i < MAX_OTHER_EMAILS; i += 1) add(`a${String(i)}@home.example`);
    expect(() => add('one.more@home.example')).toThrow('as many addresses');
  });

  it('is recognised by either address: search, import, replies, duplicates', () => {
    const { ctx, ann } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    expect(findContactByEmail(ctx, 'ANN@home.example')?.id).toBe(ann.id);
    expect(listContacts(ctx, { search: 'home.example' }).items).toHaveLength(1);
    expect(searchRecords(ctx, 'ann@home')).toMatchObject([{ hits: [{ id: ann.id }] }]);
    importContacts(ctx, 'email,first_name\nann@home.example,Anna');
    expect(getContact(ctx, ann.id)).toMatchObject({
      email: 'ann@work.example',
      firstName: 'Anna',
    });
    expect(receiveEmail(ctx, mail({ from: 'ann@home.example' }))).toEqual({
      action: 'replied',
      contactId: ann.id,
    });
    createContact(ctx, { email: 'ann+shop@home.example' });
    expect(findDuplicateContacts(ctx)).toHaveLength(1);
  });

  it('keeps all addresses in a merge', () => {
    const { ctx, ann } = setup();
    const twin = createContact(ctx, { email: 'ann@other.example' });
    addContactEmail(ctx, twin.id, { email: 'ann@home.example', label: 'home' });
    setMarketingEmail(ctx, twin.id, 'ann@home.example');
    mergeContacts(ctx, ann.id, twin.id);
    expect(contactEmails(ctx, ann.id)).toEqual([
      { address: 'ann@work.example', label: null, main: true, marketing: true },
      { address: 'ann@home.example', label: 'home', main: false, marketing: false },
      { address: 'ann@other.example', label: 'other', main: false, marketing: false },
    ]);
    const noEmail = createContact(ctx, { firstName: 'Cy', phone: '+14155550100' });
    const cy = createContact(ctx, { email: 'cy@mail.example' });
    labelContactEmail(ctx, cy.id, 'cy@mail.example', 'work');
    mergeContacts(ctx, noEmail.id, cy.id);
    expect(contactEmails(ctx, noEmail.id)).toMatchObject([
      { address: 'cy@mail.example', label: 'work' },
    ]);
  });

  it('exports and erases every address', () => {
    const { ctx, ann } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    expect(JSON.stringify(exportContactData(ctx, ann.id))).toContain('ann@home.example');
    eraseContact(ctx, ann.id, erasureConfirmation(getContact(ctx, ann.id)));
    expect(() => createContact(ctx, { email: 'x@y.example' })).not.toThrow();
    const left = (
      ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).filter(({ name }) =>
      JSON.stringify(ctx.db.prepare(`SELECT * FROM "${name}"`).all()).includes('ann@home'),
    );
    expect(left).toEqual([]);
  });

  it('asks the address typed in a form to confirm', async () => {
    const { ctx, ann, sent, transport } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    createForm(ctx, {
      id: 'f1',
      name: 'F',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
    requestOptIn(ctx, ann.id, 'f1', 'Ann@home.example');
    await sendOptInEmails(ctx, transport);
    expect(sent.map((e) => e.to)).toEqual(['ann@home.example']);
  });
});

describe('marketing to a chosen address', () => {
  it('goes to the chosen one, everything else to the main one', async () => {
    const { ctx, ann, hello, offer, sent, transport } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    setMarketingEmail(ctx, ann.id, 'ann@home.example');
    const send = (templateId: string) =>
      sendEmail(ctx, transport, { contactId: ann.id, templateId });
    expect((await send(offer.id)).toAddress).toBe('ann@home.example');
    expect((await send(hello.id)).toAddress).toBe('ann@work.example');
    expect(sent.map((e) => e.to)).toEqual(['ann@home.example', 'ann@work.example']);
    setMarketingEmail(ctx, ann.id, 'ann@work.example');
    expect((await send(offer.id)).toAddress).toBe('ann@work.example');
  });

  it('stops everywhere after an unsubscribe, wherever it came from', async () => {
    const { ctx, ann, offer, transport } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    setMarketingEmail(ctx, ann.id, 'ann@home.example');
    const m = await sendEmail(ctx, transport, { contactId: ann.id, templateId: offer.id });
    removeContactEmail(ctx, ann.id, 'ann@home.example');
    unsubscribe(ctx, ann.id, 'email', 'link', m.id);
    // Also the address the email went to, though it isn't theirs any more.
    expect(suppressionReason(ctx, 'email', 'ann@home.example')).toBe('unsubscribed');
    expect(suppressionReason(ctx, 'email', 'ann@work.example')).toBe('unsubscribed');
  });

  it('a complaint at one address stops the others, a dead address only itself', () => {
    const { ctx, ann } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@home.example', label: 'home' });
    const blocked = () => sendBlocker(ctx, ann.id, 'email', 'marketing');
    suppress(ctx, 'email', 'ann@home.example', 'hard_bounce');
    expect(blocked()).toBeNull();
    setMarketingEmail(ctx, ann.id, 'ann@home.example');
    expect(blocked()).not.toBeNull();
    setMarketingEmail(ctx, ann.id, 'ann@work.example');
    allowEmailAgain(ctx, ann);
    expect(suppressionReason(ctx, 'email', 'ann@home.example')).toBe('hard_bounce');
    ctx.db.prepare('DELETE FROM suppressions').run();
    suppress(ctx, 'email', 'ann@home.example', 'complaint');
    expect(blocked()).not.toBeNull();
    allowEmailAgain(ctx, ann);
    expect(blocked()).toBeNull();
  });
});

describe('whether incoming email makes contacts', () => {
  const from = 'new@mail.example';
  it('makes them without tickets, but not for newsletters, robots or the team', () => {
    const { ctx } = setup();
    createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const get = (n: number, over: Partial<IncomingEmail>) =>
      receiveEmail(ctx, mail({ messageId: `<${String(n)}@x>`, from, ...over }), {
        newMailContacts: true,
      });
    get(1, { headers: { list: 'yes' } });
    get(2, { headers: { 'auto-submitted': 'auto-replied' } });
    get(3, { from: 'no-reply@mail.example' });
    get(4, { from: 'sam@bloom.example' });
    expect(listContacts(ctx).items).toHaveLength(1);
    expect(get(5, {}).action).toBe('replied');
    expect(findContactByEmail(ctx, from)).not.toBeNull();
    expect(listTickets(ctx).items).toHaveLength(0);
  });

  it('can make a ticket without a contact, once', () => {
    const { ctx } = setup();
    const options = { newMailTickets: true, newMailContacts: false };
    const r = receiveEmail(ctx, mail({ from, subject: ' ' }), options);
    expect(r).toMatchObject({ action: 'unknown_sender', contactId: null });
    expect(receiveEmail(ctx, mail({ from, subject: ' ' }), options).action).toBe('duplicate');
    expect(listTickets(ctx).items).toMatchObject([{ subject: '(no subject)', contactId: null }]);
    expect(findContactByEmail(ctx, from)).toBeNull();
  });

  it('works as before when nobody chose', () => {
    const { ctx } = setup();
    expect(receiveEmail(ctx, mail({ from })).contactId).toBeNull();
    receiveEmail(ctx, mail({ from, messageId: '<2@x>' }), { newMailTickets: true });
    expect(findContactByEmail(ctx, from)).not.toBeNull();
  });
});

describe('a signature for each team member', () => {
  it('goes under emails to one person and ticket answers, not marketing', async () => {
    const { ctx, ann, hello, offer, sent, transport } = setup();
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    expect(saveSignature(ctx, sam.id, ' **Sam** <b>\nBloom ')).toBe('**Sam** <b>\nBloom');
    for (const t of [hello, offer]) {
      await sendEmail(ctx, transport, {
        contactId: ann.id,
        templateId: t.id,
        signatureOf: sam.id,
      });
    }
    expect(sent[0]?.html).toContain('<strong>Sam</strong> &lt;b&gt;');
    expect(sent[1]?.html).not.toContain('Sam</strong>');
    expect(composeEmail(ctx, hello.id, ann.id, 'x').text).not.toContain('Sam');
    const ticket = createTicket(ctx, { subject: 'Help', contactId: ann.id, channel: 'email' });
    const answer = (c: Ctx) =>
      answerTicket(c, ticket.id, { body: 'Sure' }, { email: transport }).then(
        () => sent.at(-1)?.text,
      );
    expect(await answer({ ...ctx, actor: actorFor(sam) })).toContain('Bloom');
    expect(await answer(ctx)).not.toContain('Bloom');
    saveSignature(ctx, sam.id, '');
    expect(getSignature(ctx, sam.id)).toBe('');
    expect(() => saveSignature(ctx, sam.id, 'x'.repeat(2001))).toThrow('signature');
  });
});

type Zone = Record<string, unknown>;
const none = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));
/** DNS from a list: "TXT name" -> answer. 'down' makes a question fail. */
function dns(zone: Zone): Dns & { asked: string[] } {
  const asked: string[] = [];
  const ask = (type: string) => (name: string) => {
    asked.push(`${type} ${name}`);
    const found = zone[`${type} ${name}`] ?? zone[type];
    if (found === 'down')
      return Promise.reject(Object.assign(new Error('x'), { code: 'ETIMEOUT' }));
    return found === undefined ? none() : Promise.resolve(found as never);
  };
  return {
    asked,
    resolveTxt: ask('TXT'),
    resolveMx: ask('MX'),
    resolve4: ask('A'),
    resolve6: ask('AAAA'),
  };
}

describe('sender check', () => {
  const check = async (zone: Zone, input: unknown = {}, server = 'smtp.gmail.com') => {
    const { ctx } = setup();
    const r = await checkSender(ctx, input, server, dns(zone));
    return Object.fromEntries(r.findings.map((f) => [f.key, f]));
  };
  const D = 'bloom.example';

  it('says what is right', async () => {
    const r = await check({
      [`TXT ${D}`]: [['other=1'], ['v=spf1 include:_spf.goo', 'gle.com ~all']],
      [`TXT google._domainkey.${D}`]: [['v=DKIM1; p=MIIB']],
      [`TXT _dmarc.${D}`]: [['v=DMARC1; p=reject']],
    });
    expect([r.spf?.state, r.dkim?.state, r.dmarc?.state]).toEqual(['good', 'good', 'good']);
    expect(r.spf?.found).toBe('v=spf1 include:_spf.google.com ~all');
    expect(r.dmarc?.says).toContain('refused');
  });

  it('says what to add, without claiming the DKIM key is missing', async () => {
    const r = await check({});
    expect(r.spf).toMatchObject({
      state: 'fix',
      add: { name: D, value: 'v=spf1 include:_spf.google.com ~all' },
    });
    expect(r.dkim).toMatchObject({ state: 'unsure' });
    expect(r.dkim?.says).toContain('does not mean it is missing');
    expect(r.dmarc).toMatchObject({ state: 'fix', add: { name: `_dmarc.${D}` } });
    expect((await check({}, {}, 'mail.other.example')).spf?.add).toBeNull();
    expect((await check({}, { selector: 'Abc' })).dkim?.says).toContain('no key called "abc"');
    await expect(check({}, { selector: 'a b' })).rejects.toThrow('key name');
  });

  it('spots records that do not work', async () => {
    const spf = async (...records: string[]) =>
      (await check({ [`TXT ${D}`]: records.map((r) => [r]) })).spf;
    expect((await spf('v=spf1 a ~all', 'v=spf1 mx ~all'))?.says).toContain('2 lists');
    expect((await spf('v=spf1 +all'))?.says).toContain('everyone');
    expect(await spf('v=spf1 mx ~all')).toMatchObject({ state: 'unsure' });
    const dmarc = async (...records: string[]) =>
      (await check({ [`TXT _dmarc.${D}`]: records.map((r) => [r]) })).dmarc;
    expect((await dmarc('v=DMARC1; p=none'))?.next).toContain('quarantine');
    expect((await dmarc('v=DMARC1; p=quarantine'))?.says).toContain('spam');
    expect(await dmarc('v=DMARC1; p=oops')).toMatchObject({ state: 'fix' });
    expect((await dmarc('v=DMARC1; p=none', 'v=DMARC1; p=reject'))?.says).toContain('more than');
    expect(
      (await check({ [`TXT s9._domainkey.${D}`]: [['v=DKIM1; p=']] }, { selector: 's9' })).dkim
        ?.says,
    ).toContain('switched off');
  });

  it('says so when it could not look, needs an address, and leaves mail services alone', async () => {
    const r = await check({ TXT: 'down' });
    for (const f of Object.values(r)) expect(f).toMatchObject({ state: 'unsure' });
    await expect(checkSender(makeCtx(), {})).rejects.toThrow('Settings first');
    const { ctx } = setup();
    saveSettings(ctx, { fromEmail: 'bloom@gmail.com' });
    expect(await checkSender(ctx, {}, '', dns({}))).toMatchObject({
      sharedDomain: true,
      findings: [],
    });
  });
});

describe('checking addresses before sending', () => {
  it('reads how an address is written', () => {
    expect(addressMistake('ann@gmial.com')).toMatchObject({
      kind: 'typo',
      suggestion: 'ann@gmail.com',
    });
    expect(addressMistake('ann..lee@mail.example')).toMatchObject({
      kind: 'format',
      suggestion: 'ann.lee@mail.example',
    });
    expect(addressMistake('nonsense')).toMatchObject({ kind: 'format', suggestion: null });
    expect(addressMistake('ann@mail.example')).toBeNull();
  });

  it('asks DNS whether the domain takes email, and nothing else', async () => {
    const kind = async (address: string, zone: Zone) => {
      const r = await checkAddress(address, dns(zone));
      return r.asked ? (r.problem?.kind ?? 'fine') : 'unknown';
    };
    const mx = [{ exchange: 'mx.x', priority: 1 }];
    expect(await kind('a@x.example', { MX: mx })).toBe('fine');
    expect(await kind('a@x.example', { MX: [{ exchange: '', priority: 0 }] })).toBe('no_mail');
    expect(await kind('a@x.example', {})).toBe('no_mail');
    expect(await kind('a@x.example', { A: ['1.2.3.4'] })).toBe('fine');
    expect(await kind('a@x.example', { AAAA: ['::1'] })).toBe('fine');
    expect(await kind('a@x.example', { MX: 'down' })).toBe('unknown');
    expect(await kind('a@x.example', { A: 'down' })).toBe('unknown');
    expect(await kind('info@x.example', { MX: mx })).toBe('shared');
    expect(await kind('nonsense', {})).toBe('format');
    expect(await kind('a@gmial.com', { MX: mx })).toBe('typo');
  });

  it('goes through everyone or a list, and puts the right address in place', async () => {
    const { ctx, ann } = setup();
    addContactEmail(ctx, ann.id, { email: 'ann@gmial.com', label: 'home' });
    setMarketingEmail(ctx, ann.id, 'ann@gmial.com');
    const bo = createContact(ctx, { email: 'bo@gone.example' });
    const zone = dns({
      'MX work.example': [{ exchange: 'mx', priority: 1 }],
      'MX gmial.com': 'down',
    });
    const all = await checkAddresses(ctx, {}, zone);
    expect(all).toMatchObject({ checked: 3, unanswered: 1 });
    expect(all.problems.map((p) => [p.name, p.kind])).toEqual([
      ['bo@gone.example', 'no_mail'],
      ['Ann', 'typo'],
    ]);
    const list = createHandPickedList(ctx, { name: 'VIP' });
    addToList(ctx, { id: list.id, contactIds: [bo.id] });
    expect(await checkAddresses(ctx, { segmentId: list.id }, zone)).toMatchObject({ checked: 1 });

    const fix = (contactId: string, from: string, to: string) =>
      correctAddress(ctx, { contactId, from, to });
    fix(ann.id, 'ann@gmial.com', 'ann@gmail.com');
    expect(contactEmails(ctx, ann.id)[1]).toMatchObject({
      address: 'ann@gmail.com',
      label: 'home',
      marketing: true,
    });
    expect(fix(bo.id, 'bo@gone.example', 'bo@here.example').email).toBe('bo@here.example');
    expect(() => fix(bo.id, 'bo@gone.example', 'bo@new.example')).toThrow('changed since');
    expect(() => fix(bo.id, 'bo@here.example', 'nope')).toThrow('not a full email');
    expect(() => fix(ann.id, 'ann@work.example', 'ann@gmail.com')).toThrow('already have');
    expect(() => fix(ann.id, 'ann@gmail.com', 'bo@here.example')).toThrow('already exists');
  });
});

it('shows who was copied in the list of a person’s messages', async () => {
  const { ctx, ann, hello, transport } = setup();
  await sendEmail(ctx, transport, { contactId: ann.id, templateId: hello.id });
  expect(listMessages(ctx, ann.id)).toMatchObject([{ cc: [], bcc: [], attachments: [] }]);
});
