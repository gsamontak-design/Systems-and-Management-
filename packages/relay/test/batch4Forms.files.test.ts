import { expect, it } from 'vitest';
import {
  builtInActions,
  collectFormFiles,
  createForm,
  createLandingPage,
  createWorkflow,
  defineCustomField,
  findContactByEmail,
  contactTimeline,
  listFiles,
  MAX_FORM_FILES as APP_MAX,
  publishFormStates,
  pullRelay,
  registerReadDocument,
  setWorkflowStatus,
  tick,
} from '@sam/core';
import { MAX_FORM_FILES } from '../src/formUpload.js';
import { FORM_FILE, MAX_FORM_UPLOADS, SiteStore } from '../src/store.js';
import { connected } from './batch4Forms.helpers.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, ...Array<number>(60).fill(9)]);
const file = (name: string, bytes: Uint8Array<ArrayBuffer> = PNG) => new File([bytes], name);
const body = (fields: Record<string, string | File>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};

async function jobs() {
  const r = await connected();
  createForm(r.ctx, {
    id: 'jobs',
    name: 'Jobs',
    fields: [
      { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
      { key: 'cv', label: 'Your CV', type: 'file', required: true },
      { key: 'pic', label: 'A picture', type: 'file' },
    ],
  });
  await publishFormStates(r.ctx, r.fetchImpl);
  const uploads = () => r.sql.exec('SELECT id FROM portal_uploads').toArray();
  return { ...r, uploads };
}

it('a file goes sealed through the relay onto the person, once', async () => {
  const r = await jobs();
  expect(APP_MAX).toBe(MAX_FORM_FILES);
  const ok = await r.send('/f/jobs', body({ email: 'ann@m.example', cv: file('me.exe') }));
  expect(ok.status).toBe(200);
  expect(ok.text).toContain('Thank you');
  expect(r.uploads()).toHaveLength(1);
  const kept = r.sql.exec('SELECT bytes FROM document_parts').toArray()[0]?.bytes as unknown;
  expect(Buffer.from(kept as ArrayBuffer).toString()).not.toContain('me.exe');

  await pullRelay(r.ctx, r.fetchImpl);
  expect(await collectFormFiles(r.ctx, r.ws, r.fetchImpl)).toEqual({ saved: 1, refused: 0 });
  expect(await collectFormFiles(r.ctx, r.ws, r.fetchImpl)).toEqual({ saved: 0, refused: 0 });
  const ann = findContactByEmail(r.ctx, 'ann@m.example')?.id ?? '';
  const [saved] = listFiles(r.ctx, 'contact', ann);
  // Named by what it really is.
  expect(saved?.name).toBe('me.png');
  const event = contactTimeline(r.ctx, ann).items.find((e) => e.type === 'form.file');
  expect(event?.contactId).toBe(ann);
  expect(event?.properties).toMatchObject({ fileId: saved?.id, form: 'jobs', question: 'Your CV' });
  expect(r.uploads()).toEqual([]);
});

it('refuses what is not a picture or PDF, too big, or not asked for', async () => {
  const r = await jobs();
  const email = 'ann@m.example';
  const text = new TextEncoder().encode('MZ a program');
  expect((await r.send('/f/jobs', body({ email, cv: file('cv.pdf', text) }))).status).toBe(415);
  const big = new Uint8Array(5 * 1024 * 1024 + 1);
  big.set(PNG);
  const tooBig = await r.send('/f/jobs', body({ email, cv: file('a.png', big) }));
  expect(tooBig.status).toBe(413);
  expect(tooBig.text).toContain('5 MB');
  expect((await r.send('/f/jobs', body({ email, other: file('a.png') }))).status).toBe(400);
  expect((await r.send('/f/unknown', body({ email, cv: file('a.png') }))).status).toBe(400);
  const twice = body({ email, cv: file('a.png') });
  twice.append('cv', file('b.png'));
  expect((await r.send('/f/jobs', twice)).status).toBe(400);
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${String(i)}`, 'x']));
  expect((await r.send('/f/jobs', body(many))).status).toBe(400);
  const broken = await r.fetchImpl(`${r.base}/f/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=x', accept: 'application/json' },
    body: 'nonsense',
  });
  expect(broken.status).toBe(400);
  // Not even read when it says it is far too big.
  const huge = await r.fetchImpl(`${r.base}/f/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '99999999' },
    body: 'x',
  });
  expect(huge.status).toBe(413);
  expect(r.uploads()).toEqual([]);
});

it('a question left empty is no file, bots are ignored, and closed forms stay closed', async () => {
  const r = await jobs();
  const empty = new File([], '');
  const email = 'ann@m.example';
  expect((await r.send('/f/jobs', body({ email, cv: empty }))).status).toBe(200);
  const trapped = body({ email, cv: file('a.png'), _hp: 'bot' });
  expect((await r.send('/f/jobs', trapped)).status).toBe(200);
  expect(r.uploads()).toEqual([]);
  await r.put('/forms', { forms: [{ id: 'jobs', left: 0, closesAt: null, message: 'Closed.' }] });
  expect((await r.send('/f/jobs', body({ email, cv: file('a.png') }))).status).toBe(410);
});

it('limits how many files wait, apart from the portal, and how often one visitor sends', async () => {
  const r = await jobs();
  const store = new SiteStore(r.sql);
  const now = new Date();
  const bytes = new Uint8Array(3).buffer;
  for (let i = 0; i < MAX_FORM_UPLOADS; i++) {
    expect(store.addPortalUpload(`${FORM_FILE}${String(i)}`, bytes, now)).toBe(true);
  }
  expect(store.addPortalUpload('from-portal', bytes, now)).toBe(true);
  const full = await r.send('/f/jobs', body({ email: 'a@m.example', cv: file('a.png') }));
  expect(full.status).toBe(503);
  expect(full.text).toContain('Too many files');
  const from = { 'cf-connecting-ip': '203.0.113.9' };
  let last = 0;
  for (let i = 0; i < 21; i++) {
    last = (await r.send('/f/jobs', body({ email: 'a@m.example' }), from)).status;
  }
  expect(last).toBe(429);
});

it('checks which questions the app names', async () => {
  const r = await connected();
  const one = { id: 'jobs', left: null, closesAt: null, message: 'x' };
  for (const files of [['a', 'b', 'c', 'd'], ['UPPER'], 'cv', [1]]) {
    expect((await r.put('/forms', { forms: [{ ...one, files }] })).status).toBe(400);
  }
  const page = createLandingPage(r.ctx, {
    slug: 'p',
    title: 'P',
    blocks: [{ type: 'text', text: 'x' }],
  });
  expect(page.slug).toBe('p');
});

it('starts an automation that reads the document that came', async () => {
  const r = await jobs();
  const { ctx } = r;
  defineCustomField(ctx, { objectType: 'contact', key: 'inv', label: 'Invoice', type: 'text' });
  const registry = registerReadDocument(
    builtInActions(),
    () => ({
      name: 'fake',
      chat: () => Promise.resolve({ content: '{"invoiceNumber":"INV-7"}', toolCalls: [] }),
    }),
    r.ws,
    {
      pdf: () => Promise.reject(new Error('not a pdf')),
      picture: () => Promise.resolve([[{ text: 'Invoice INV-7', x: 0, y: 0, h: 1 }]]),
    },
  );
  const flow = createWorkflow(ctx, registry, {
    name: 'Read it',
    definition: {
      trigger: { type: 'event', eventType: 'form.file' },
      entry: 'read',
      nodes: [
        {
          id: 'read',
          type: 'action',
          action: 'read_document',
          params: { facts: [{ name: 'invoiceNumber', saveTo: 'inv' }] },
          next: null,
        },
      ],
    },
  });
  setWorkflowStatus(ctx, registry, flow.id, 'active');
  await r.send('/f/jobs', body({ email: 'ann@m.example', cv: file('bill.png') }));
  ctx.advance(1000);
  await pullRelay(ctx, r.fetchImpl);
  await collectFormFiles(ctx, r.ws, r.fetchImpl);
  await tick(ctx, registry);
  expect(findContactByEmail(ctx, 'ann@m.example')?.custom).toEqual({ inv: 'INV-7' });
});
