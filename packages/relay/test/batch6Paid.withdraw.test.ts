import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  availableSlots,
  bookingReference,
  bookSlot,
  createBookingPage,
  createContact,
  createFirstOwner,
  createInvoice,
  createUser,
  eraseContact,
  exportContactData,
  issueInvoice,
  listNotifications,
  listTasks,
  listWithdrawals,
  mergeContacts,
  noteRelayCan,
  publishWithdrawPage,
  pullRelay,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
  saveWithdrawSettings,
  sendBookingEmails,
  sendWithdrawalReceipts,
  setWithdrawalDone,
  withdrawUrl,
  type OutgoingEmail,
} from '@sam/core';
import { makeCtx } from '../../core/test/helpers.js';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (st.reader) {
        const rows = st.all(...bindings) as Record<string, SqlValue>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

async function connected() {
  const ctx = makeCtx();
  const site = new RelaySite({ storage: { sql: memorySql() } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const owner = createFirstOwner(ctx, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  saveSettings(ctx, {
    businessName: 'Bloom <GmbH>',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'EUR',
  });
  const res = await worker.fetch(
    new Request(`${RELAY}/v1/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    }),
    env,
  );
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  saveSettings(ctx, { publicBaseUrl: relayPublicBaseUrl(conn) });
  const fetchImpl = ((input: string, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  noteRelayCan(ctx, { can: ['withdraw'] });
  const url = `${relayPublicBaseUrl(conn)}/withdraw`;
  const post = async (fields: Record<string, string>) => {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '203.0.113.7',
      },
      body: new URLSearchParams(fields).toString(),
    });
    return { status: r.status, text: await r.text() };
  };
  return { ctx, owner, fetchImpl, url, post };
}
const on = { kinds: ['booking', 'invoice'], excluded: 'tours on a <fixed> day', read: true };
const ID = '11111111-2222-4333-8444-555555555555';

describe('withdraw from contract here', () => {
  it('is off until the owner has read the note, and can be closed again', async () => {
    const { ctx, owner, fetchImpl, url, post } = await connected();
    await publishWithdrawPage(ctx, fetchImpl);
    expect((await fetchImpl(url)).status).toBe(404);
    expect((await post({ step: 'confirm' })).status).toBe(404);
    expect(withdrawUrl(ctx)).toBeNull();
    const admin = createUser(ctx, {
      email: 'a@bloom.example', name: 'Al', password: 'correct horse battery', role: 'admin',
    }); // prettier-ignore
    expect(() => saveWithdrawSettings(ctx, admin, on)).toThrow('Only the owner');
    expect(() => saveWithdrawSettings(ctx, owner, { ...on, read: false })).toThrow('read the note');
    expect(saveWithdrawSettings(ctx, owner, on)).toMatchObject({ readBy: 'Sam' });
    await publishWithdrawPage(ctx, fetchImpl);
    expect(withdrawUrl(ctx)).toBe(url);
    expect(withdrawUrl(ctx, 'order')).toBeNull();
    const page = await (await fetchImpl(`${url}?ref=${encodeURIComponent('"><b>')}`)).text();
    expect(page).toContain('Withdraw from contract here');
    expect(page).toContain('tours on a &lt;fixed&gt; day');
    expect(page).not.toMatch(/"><b>|<textarea|reason<br>/);
    saveWithdrawSettings(ctx, owner, { ...on, kinds: [] });
    await publishWithdrawPage(ctx, fetchImpl);
    expect((await fetchImpl(url)).status).toBe(404);
  });

  it('takes two steps, gives a dated receipt, finds the sale and makes one task', async () => {
    const { ctx, owner, fetchImpl, post } = await connected();
    saveWithdrawSettings(ctx, owner, on);
    await publishWithdrawPage(ctx, fetchImpl);
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    const inv = issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: ann.id, lines: [{ name: 'Course', quantity: 1, unitPrice: 9 }] }).id,
    ); // prettier-ignore
    const said = { id: ID, name: 'Ann <i>', reference: 'INV-1001', email: 'Ann@mail.example' };
    for (const [field, problem] of [
      ['name', 'your name'], ['reference', 'which contract'], ['email', 'check your email'],
    ] as const) {
      const r = await post({ ...said, [field]: ' ' });
      expect([r.status, r.text.includes(problem)]).toEqual([400, true]);
    } // prettier-ignore
    const second = await post(said);
    expect(second.text).toContain('Confirm withdrawal');
    expect(second.text).toContain('Ann &lt;i&gt;');
    // Nothing is kept before the second step.
    await pullRelay(ctx, fetchImpl);
    expect(listWithdrawals(ctx)).toEqual([]);

    const done = await post({ ...said, step: 'confirm' });
    expect(done.text).toContain('Your withdrawal is received');
    expect(done.text).toMatch(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect(done.text).toContain('Receipt 11111111');
    // A second click on the same page is the same withdrawal.
    await post({ ...said, step: 'confirm' });
    await pullRelay(ctx, fetchImpl);
    const [w, ...more] = listWithdrawals(ctx);
    expect(more).toEqual([]);
    expect(w).toMatchObject({
      receipt: '11111111', reference: 'INV-1001', contactId: ann.id, invoiceId: inv.id, sale: 'INV-1001',
      soldOn: '2026-12-03', endsOn: '2026-12-17',
    }); // prettier-ignore
    const tasks = listTasks(ctx, {}).items;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: 'Ann <i> withdraws from INV-1001', contactId: ann.id });
    expect(JSON.stringify(listNotifications(ctx, owner.id))).toContain('withdraws from INV-1001');

    // The email waits for a mailbox that works.
    const sent: OutgoingEmail[] = [];
    const broken = { send: () => Promise.reject(new Error('mailbox closed')) };
    expect(await sendWithdrawalReceipts(ctx, broken)).toEqual({ sent: 0, failed: 1 });
    expect(listWithdrawals(ctx)[0]?.receiptProblem).toBe('mailbox closed');
    const mail = {
      send: (m: OutgoingEmail) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    expect(await sendWithdrawalReceipts(ctx, mail)).toEqual({ sent: 1, failed: 0 });
    expect(await sendWithdrawalReceipts(ctx, mail)).toEqual({ sent: 0, failed: 0 });
    expect(sent[0]?.to).toBe('Ann@mail.example');
    expect(sent[0]?.text).toContain('number 11111111');
    expect(sent[0]?.html).toContain('Ann &lt;i&gt;');

    setWithdrawalDone(ctx, owner, w?.id ?? '', true);
    expect(listWithdrawals(ctx)[0]?.doneBy).toBe('Sam');
    setWithdrawalDone(ctx, owner, w?.id ?? '', false);
    expect(listWithdrawals(ctx)[0]?.doneAt).toBeNull();
    expect(() => {
      setWithdrawalDone(ctx, owner, 'x', true);
    }).toThrow('not found');

    const twin = createContact(ctx, { email: 'ann2@mail.example' });
    mergeContacts(ctx, twin.id, ann.id);
    expect(listWithdrawals(ctx)[0]?.contactId).toBe(twin.id);
    expect(exportContactData(ctx, twin.id).withdrawals).toHaveLength(1);
    eraseContact(ctx, twin.id, 'ann2@mail.example');
    expect(listWithdrawals(ctx)).toEqual([]);
  });

  it('never ties a sale to someone with another address', async () => {
    const { ctx, owner, fetchImpl, post } = await connected();
    saveWithdrawSettings(ctx, owner, on);
    await publishWithdrawPage(ctx, fetchImpl);
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: ann.id, lines: [{ name: 'A', quantity: 1, unitPrice: 9 }] }).id,
    ); // prettier-ignore
    await post({ name: 'Eve', reference: 'INV-1001', email: 'eve@mail.example', step: 'confirm' });
    await pullRelay(ctx, fetchImpl);
    expect(listWithdrawals(ctx)[0]).toMatchObject({ invoiceId: null, contactId: null, sale: null });
    expect(listTasks(ctx, {}).items[0]?.details).toContain('found no sale');
  });

  it('says so when it did not get through', async () => {
    const { ctx, owner, fetchImpl, post } = await connected();
    saveWithdrawSettings(ctx, owner, on);
    await publishWithdrawPage(ctx, fetchImpl);
    const say = () => post({ name: 'A', reference: 'x', email: 'a@mail.example', step: 'confirm' });
    let last = await say();
    for (let i = 0; i < 20; i++) last = await say();
    expect(last.status).toBe(503);
    expect(last.text).toContain('<strong>not</strong> received');
    expect(last.text).toContain('hi@bloom.example');
  });

  it('puts the link with the booking’s own number in its confirmation', async () => {
    const { ctx, owner, fetchImpl, post } = await connected();
    saveWithdrawSettings(ctx, owner, on);
    await publishWithdrawPage(ctx, fetchImpl);
    const page = createBookingPage(ctx, { title: 'Lesson', slug: 'lesson', durationMinutes: 30 });
    const slot = availableSlots(ctx, page.id)[0];
    const b = bookSlot(ctx, {
      page: page.id, start: slot?.start ?? '', name: 'Ann', email: 'ann@mail.example',
    }); // prettier-ignore
    const sent: OutgoingEmail[] = [];
    await sendBookingEmails(ctx, {
      send: (m) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    });
    const ref = bookingReference(b);
    expect(sent[0]?.text).toContain(`/withdraw?ref=${ref}`);
    await post({ name: 'Ann', reference: `my lesson ${ref}`, email: 'ann@mail.example', step: 'confirm' }); // prettier-ignore
    await pullRelay(ctx, fetchImpl);
    expect(listWithdrawals(ctx)[0]).toMatchObject({ bookingId: b.id, sale: 'Booking “Lesson”' });
  });

  it('copes with a relay that is too old or refuses', async () => {
    const { ctx, owner } = await connected();
    saveWithdrawSettings(ctx, owner, on);
    const answer = (status: number) => () => Promise.resolve(new Response('{}', { status }));
    await expect(publishWithdrawPage(ctx, answer(404))).rejects.toThrow('relay');
    await expect(publishWithdrawPage(ctx, answer(500))).rejects.toThrow('500');
    noteRelayCan(ctx, null);
    expect(withdrawUrl(ctx)).toBeNull();
    await publishWithdrawPage(ctx, () => Promise.reject(new Error('not asked')));
  });
});
