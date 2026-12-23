import { describe, expect, it } from 'vitest';
import {
  createContact,
  createTemplate,
  initWorkspace,
  type Contact,
  type OutgoingEmail,
} from '@sam/core';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const b64 = (text: string) => Buffer.from(text).toString('base64');
const nothing = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));

async function start() {
  const sent: OutgoingEmail[] = [];
  const app = await owner({
    workspace: initWorkspace(tempDir('email-ops'), { name: 'Shop' }),
    channels: {
      email: {
        send: (e: OutgoingEmail) => {
          sent.push(e);
          return Promise.resolve({ providerMessageId: 'p' });
        },
      },
    },
    dns: { resolveTxt: nothing, resolveMx: nothing, resolve4: nothing, resolve6: nothing },
  });
  await app.ok('saveSettings', {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
  });
  const ann = createContact(app.ctx, { firstName: 'Ann', email: 'ann@work.example' });
  const hello = createTemplate(app.ctx, {
    name: 'Hello',
    kind: 'transactional',
    subject: 'Hello',
    body: 'Hi',
  });
  return { ...app, sent, ann, hello };
}

describe('email operations', () => {
  it('sends one email with copies, files and the sender’s signature', async () => {
    const { ok, call, sent, ann, hello } = await start();
    expect(await ok('saveSignature', { text: '**Sam**' })).toEqual({ text: '**Sam**' });
    expect(await ok('signature')).toEqual({ text: '**Sam**' });
    const files = await ok<{ id: string }[]>('addTemplateFile', {
      templateId: hello.id,
      name: 'menu.txt',
      data: b64('menu'),
    });
    expect(await ok('templateFiles', { templateId: hello.id })).toEqual(files);
    const file = await ok<{ id: string }>('attachFile', {
      recordType: 'contact',
      recordId: ann.id,
      name: 'quote.txt',
      data: b64('quote'),
    });
    const send = { templateId: hello.id, contactId: ann.id };
    expect(
      await ok('sendEmail', {
        ...send,
        cc: ['boss@bloom.example'],
        bcc: ['secret@bloom.example'],
        fileIds: [file.id],
      }),
    ).toMatchObject({ status: 'sent', attachments: ['menu.txt', 'quote.txt'] });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.html).toContain('<strong>Sam</strong>');
    expect((await ok<{ text: string }>('previewEmail', send)).text).toContain('Sam');
    expect((await call('sendEmail', { ...send, cc: 'boss@bloom.example' })).status).toBe(400);
    expect(await ok('removeTemplateFile', { id: files[0]?.id })).toEqual([]);
    await ok('addTemplateFile', { templateId: hello.id, name: 'b.txt', data: b64('b') });
    await ok('deleteTemplate', { id: hello.id });
  });

  it('manages a person’s addresses, and unblocks them together', async () => {
    const { ok, ann } = await start();
    const contactId = ann.id;
    await ok('addContactEmail', {
      contactId,
      address: { email: 'ann@home.example', label: 'home' },
    });
    await ok('labelContactEmail', { contactId, email: 'ann@work.example', label: 'work' });
    await ok('setMarketingEmail', { contactId, email: 'ann@home.example' });
    const consent = async () =>
      (
        await ok<{ channel: string; address: string; suppressed: string | null }[]>('consent', {
          contactId,
        })
      )[0];
    expect(await consent()).toMatchObject({ address: 'ann@home.example', suppressed: null });
    await ok('unsubscribe', { contactId, channel: 'email' });
    await ok('setMainEmail', { contactId, email: 'ann@home.example' });
    expect((await consent())?.suppressed).toBe('unsubscribed');
    await ok('unsuppress', { contactId, channel: 'email' });
    expect((await consent())?.suppressed).toBeNull();
    await ok('removeContactEmail', { contactId, email: 'ann@home.example' });
    expect(await ok('contactEmails', { contactId })).toMatchObject([
      { address: 'ann@work.example', main: true },
    ]);
  });

  it('checks addresses and the sender through DNS only', async () => {
    const { ok, ann, sent } = await start();
    expect(await ok('checkAddress', { email: 'x@gmial.com' })).toMatchObject({
      problem: { kind: 'no_mail', suggestion: 'x@gmail.com' },
    });
    const all = await ok<{ problems: { contactId: string }[] }>('checkAddresses');
    expect(all.problems.map((p) => p.contactId)).toContain(ann.id);
    expect(
      (
        await ok<Contact>('correctAddress', {
          contactId: ann.id,
          from: 'ann@work.example',
          to: 'ann@works.example',
        })
      ).email,
    ).toBe('ann@works.example');
    const { findings } = await ok<{ findings: { state: string }[] }>('checkSender');
    expect(findings.map((f) => f.state)).toEqual(['fix', 'unsure', 'fix']);
    await ok('checkSender', { selector: 'k1' });
    expect(sent).toHaveLength(0);
  });

  it('keeps settings with admins and changes from viewers', async () => {
    const { ctx, base, ann } = await start();
    const viewer = await teammate(ctx, base, 'viewer');
    const staff = await teammate(ctx, base, 'staff');
    expect(await viewer('contactEmails', { contactId: ann.id })).toBe(200);
    for (const op of ['addContactEmail', 'correctAddress', 'addTemplateFile', 'checkAddresses']) {
      expect(await viewer(op, {})).toBe(403);
    }
    for (const op of ['setNewMailContacts', 'checkSender']) {
      expect(await staff(op, { on: true })).toBe(403);
    }
  });
});
