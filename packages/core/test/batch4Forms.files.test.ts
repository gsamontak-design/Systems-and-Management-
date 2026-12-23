import { describe, expect, it } from 'vitest';
import { exportContactData, eraseContact, erasureConfirmation } from '../src/crm/privacy.js';
import { initWorkspace } from '../src/config/workspace.js';
import { createForm, formEmbedHtml, submitForm, updateForm } from '../src/forms/forms.js';
import { collectFormFiles } from '../src/forms/collectFormFiles.js';
import {
  decideHeldEntry,
  listHeldEntries,
  publishFormStates,
  receiveFormEntry,
} from '../src/forms/heldEntries.js';
import { listTasks } from '../src/crm/activities.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { createContact, findContactByEmail, getContact } from '../src/crm/contacts.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { relayCan } from '../src/relay/relayCan.js';
import { makeCtx, tempDir, type TestCtx } from './helpers.js';

const email = { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' };
const cv = { key: 'cv', label: 'Your CV', type: 'file', required: true };
const formWith = (...extra: object[]) =>
  ({ id: 'jobs', name: 'Jobs', fields: [email, ...extra] }) as Parameters<typeof createForm>[1];
const connect = (ctx: TestCtx) =>
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'site_1234567890123456',
    pullKey: 'pull-key-that-is-long-enough',
  });
/** A relay that answers the forms with these skills. */
const answering =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(Response.json(body, { status }));
const sent = (id: string) => [{ key: 'cv', id, name: 'cv.pdf', size: 5 }];
const files = (ctx: TestCtx) =>
  ctx.db.prepare('SELECT status, contact_id FROM form_files ORDER BY id').all() as {
    status: string;
    contact_id: string | null;
  }[];

describe('a question for a file on a form', () => {
  it('is checked when the form is saved', () => {
    const ctx = makeCtx();
    expect(() => createForm(ctx, formWith({ ...cv, saveTo: 'firstName' }))).toThrow('is a file');
    const four = [1, 2, 3, 4].map((n) => ({ ...cv, key: `f${String(n)}` }));
    expect(() => createForm(ctx, formWith(...four))).toThrow('3 files at most');
    createForm(ctx, formWith(cv));
    const popup = { title: 'Hi', when: 'seconds', amount: 1, againAfterDays: 1 } as const;
    expect(() => updateForm(ctx, 'jobs', { popup })).toThrow("can't ask for a file");
  });

  it('shows only when the relay can take files, and is required only then', async () => {
    const ctx = makeCtx();
    const form = createForm(ctx, formWith(cv));
    const html = formEmbedHtml(form, 'https://r.example');
    expect(html).toContain('enctype="multipart/form-data"');
    expect(html).toContain('type="file"');
    const old = formEmbedHtml(form, 'https://r.example', { files: false });
    expect(old).not.toContain('type="file"');
    expect(old).not.toContain('enctype');

    connect(ctx);
    await publishFormStates(ctx, answering({ ok: true }));
    expect(relayCan(ctx, 'files')).toBe(false);
    submitForm(ctx, 'jobs', { email: 'a@b.example' }, { key: '1' });
    let body = '';
    await publishFormStates(ctx, (_url, init) => {
      body = init?.body as string;
      return Promise.resolve(Response.json({ ok: true, can: ['files', 'other'] }));
    });
    expect(JSON.parse(body)).toMatchObject({ forms: [{ id: 'jobs', left: null, files: ['cv'] }] });
    expect(relayCan(ctx, 'files')).toBe(true);
    expect(() => submitForm(ctx, 'jobs', { email: 'a@b.example' }, { key: '2' })).toThrow(
      'Your CV is required',
    );
    // An older relay again: it says so by its silence.
    await publishFormStates(ctx, answering({}, 404));
    expect(relayCan(ctx, 'files')).toBe(false);
  });
});

describe('files that came with an entry', () => {
  it('are noted once for the person; text in place of a file does not count', () => {
    const ctx = makeCtx();
    createForm(ctx, formWith({ ...cv, required: false }));
    const at = ctx.now();
    const entry = { formId: 'jobs', fields: { email: 'a@b.example', cv: 'fake.pdf' }, at };
    const plain = receiveFormEntry(ctx, { ...entry, key: 'a' });
    expect(plain?.properties.answers).toEqual({});
    const real = { ...entry, key: 'b', files: sent('form-1') };
    expect(receiveFormEntry(ctx, real)?.properties.answers).toEqual({ cv: 'cv.pdf' });
    receiveFormEntry(ctx, real);
    expect(files(ctx)).toEqual([{ status: 'waiting', contact_id: plain?.contactId }]);
    expect(() => receiveFormEntry(ctx, { ...entry, key: 'c', files: [{ id: '../x' }] })).toThrow(
      'files',
    );
  });

  it('wait with a held entry, then follow the decision', () => {
    const ctx = makeCtx();
    createForm(ctx, formWith({ ...cv, required: false }));
    const hold = (key: string, fields: Record<string, string>) =>
      receiveFormEntry(ctx, {
        formId: 'jobs',
        fields,
        at: ctx.now(),
        key,
        files: sent(`form-${key}`),
      });
    expect(hold('a', { email: 'a@b.example', _took: '5' })).toBeNull();
    expect(hold('b', { email: 'c@b.example', _took: '5' })).toBeNull();
    expect(hold('c', { email: 'not an address' })).toBeNull();
    expect(files(ctx).map((f) => f.status)).toEqual(['held', 'held', 'held']);
    const held = listHeldEntries(ctx);
    expect(held[0]?.answers).toContainEqual({ question: 'Your CV', answer: 'cv.pdf' });
    const of = (e: string) => held.find((h) => h.email === e)?.id ?? '';
    decideHeldEntry(ctx, of('a@b.example'), true);
    decideHeldEntry(ctx, of('c@b.example'), false);
    const ann = findContactByEmail(ctx, 'a@b.example');
    expect(files(ctx)).toEqual([
      { status: 'waiting', contact_id: ann?.id },
      { status: 'dropped', contact_id: null },
      { status: 'held', contact_id: null },
    ]);
  });

  it('move with a merge, are in the export, and are dropped when the person is erased', () => {
    const ctx = makeCtx();
    createForm(ctx, formWith({ ...cv, required: false }));
    const at = ctx.now();
    const fields = { email: 'a@b.example' };
    receiveFormEntry(ctx, { formId: 'jobs', fields, at, key: 'a', files: sent('form-a') });
    receiveFormEntry(ctx, {
      formId: 'jobs',
      fields: { ...fields, _took: '1' },
      at,
      key: 'b',
      files: sent('form-b'),
    });
    const other = createContact(ctx, { firstName: 'Bo' });
    const ann = findContactByEmail(ctx, 'a@b.example');
    mergeContacts(ctx, other.id, ann?.id ?? '');
    expect(files(ctx)[0]?.contact_id).toBe(other.id);
    expect(exportContactData(ctx, other.id).filesSentWithForms).toHaveLength(1);
    eraseContact(ctx, other.id, erasureConfirmation(getContact(ctx, other.id)));
    expect(files(ctx).map((f) => f.status)).toEqual(['dropped', 'dropped']);
  });

  it('that are gone from the relay become a task, and a failing relay is tried again', async () => {
    const ctx = makeCtx();
    const ws = initWorkspace(tempDir('form files'), { name: 'T' });
    createForm(ctx, formWith({ ...cv, required: false }));
    receiveFormEntry(ctx, {
      formId: 'jobs',
      fields: { email: 'a@b.example' },
      at: ctx.now(),
      key: 'a',
      files: sent('form-a'),
    });
    const none = { saved: 0, refused: 0 };
    expect(await collectFormFiles(ctx, ws, answering({}))).toEqual(none);
    connect(ctx);
    await expect(collectFormFiles(ctx, ws, answering({}, 500))).rejects.toThrow('500');
    expect(files(ctx)[0]?.status).toBe('waiting');
    expect(await collectFormFiles(ctx, ws, answering({}, 404))).toEqual({ saved: 0, refused: 1 });
    expect(listTasks(ctx).items.map((t) => t.title)).toEqual(['Ask again for the file “cv.pdf”']);
    ctx.db.prepare("UPDATE form_files SET status = 'dropped', contact_id = NULL").run();
    await expect(collectFormFiles(ctx, ws, answering({}, 500))).rejects.toThrow('500');
    expect(await collectFormFiles(ctx, ws, answering({}))).toEqual(none);
    expect(files(ctx)).toEqual([]);
  });
});
