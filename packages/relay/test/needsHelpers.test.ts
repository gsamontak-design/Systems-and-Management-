import { expect, it } from 'vitest';
import {
  askHelper,
  collectHelperPhotos,
  createContact,
  createFieldJob,
  createSupplier,
  emailHelper,
  getFieldJob,
  jobHelper,
  listBills,
  listExpenses,
  listTasks,
  payBill,
  publishFormStates,
  publishHelperJobs,
  pullRelay,
  takeHelperOff,
  type OutgoingEmail,
} from '@sam/core';
import { connected } from './batch4Forms.helpers.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

it('gives a visit to a helper, who says yes, finishes it with a photo, and gets paid', async () => {
  const { ctx, ws, base, fetchImpl, send, get } = await connected();
  const who = createContact(ctx, { firstName: 'Bo', email: 'bo@x.com', phone: '+447700900123' });
  const job = createFieldJob(ctx, {
    title: 'Fix <the> tap',
    day: '2026-12-04',
    contactId: who.id,
    address: '1 Main St',
    details: 'Bring a wrench',
  });
  const pete = createSupplier(ctx, { name: 'Pete', email: 'pete@x.com' });
  const input = { supplierId: pete.id, amount: 80 };
  // The relay has not said yet that it knows helpers.
  expect(() => askHelper(ctx, job.id, input)).toThrow('relay');
  await publishFormStates(ctx, fetchImpl);
  const h = askHelper(ctx, job.id, input);
  await publishHelperJobs(ctx, fetchImpl);
  const path = (h.link ?? '').slice(base.length);
  const sent: OutgoingEmail[] = [];
  await emailHelper(ctx, { send: (m) => (sent.push(m), Promise.resolve({ providerMessageId: 'x' })) }, job.id); // prettier-ignore
  expect(sent[0]).toMatchObject({ to: 'pete@x.com' });
  expect(sent[0]?.text).toContain(h.link);
  expect(sent[0]?.html).toContain(`href="${h.link ?? ''}"`);

  const page = (await get(path)).text;
  for (const t of ['Fix &lt;the&gt; tap', '1 Main St', 'Bring a wrench', '£80.00', 'Bo']) {
    expect(page).toContain(t);
  }
  expect((await get(`${path.slice(0, -1)}${path.endsWith('A') ? 'B' : 'A'}`)).status).toBe(404);
  // Can't finish what was not accepted.
  expect((await send(path, { do: 'finish' })).status).toBe(400);
  expect((await send(path, { do: 'accept', note: 'Fine' })).status).toBe(200);
  expect((await pullRelay(ctx, fetchImpl)).saved).toBe(1);
  expect(jobHelper(ctx, job.id)).toMatchObject({ status: 'accepted', note: 'Fine' });
  await publishHelperJobs(ctx, fetchImpl);
  expect((await get(path)).text).toContain('The job is done');

  const f = new FormData();
  f.set('do', 'finish');
  f.set('note', 'New washer');
  f.set('photo1', new File([PNG], 'tap.png', { type: 'image/png' }));
  expect((await send(path, f)).status).toBe(200);
  await pullRelay(ctx, fetchImpl);
  expect(getFieldJob(ctx, job.id)).toMatchObject({ status: 'done', workDone: 'Pete: New washer' });
  expect(await collectHelperPhotos(ctx, ws, fetchImpl)).toBe(1);
  expect(getFieldJob(ctx, job.id).photos).toHaveLength(1);
  expect(await collectHelperPhotos(ctx, ws, fetchImpl)).toBe(0);
  const bill = listBills(ctx)[0];
  expect(bill).toMatchObject({ amountCents: 8000 });
  payBill(ctx, bill?.id ?? '');
  // It counts as a cost of this visit.
  expect(listExpenses(ctx)[0]).toMatchObject({ jobId: job.id });
  await publishHelperJobs(ctx, fetchImpl);
  expect((await get(path)).status).toBe(404);
});

it('stops the link when the helper is taken off, and tells when a finished visit needs a look', async () => {
  const { ctx, base, fetchImpl, send, get } = await connected();
  await publishFormStates(ctx, fetchImpl);
  const who = createContact(ctx, { firstName: 'Bo', email: 'bo@x.com' });
  const pete = createSupplier(ctx, { name: 'Pete' });
  const job = createFieldJob(ctx, { title: 'Tap', day: '2026-12-04', contactId: who.id });
  const first = askHelper(ctx, job.id, { supplierId: pete.id, amount: 0 });
  await publishHelperJobs(ctx, fetchImpl);
  const path = (first.link ?? '').slice(base.length);
  // Someone else is asked while the first still has the page open: their answer counts no more.
  expect((await send(path, { do: 'accept' })).status).toBe(200);
  const second = askHelper(ctx, job.id, { supplierId: pete.id, amount: 0 });
  expect((await pullRelay(ctx, fetchImpl)).saved).toBe(0);
  expect(jobHelper(ctx, job.id)?.status).toBe('asked');
  await publishHelperJobs(ctx, fetchImpl);
  expect((await get(path)).status).toBe(404);

  const to = (second.link ?? '').slice(base.length);
  await send(to, { do: 'accept' });
  await pullRelay(ctx, fetchImpl);
  await publishHelperJobs(ctx, fetchImpl);
  ctx.db
    .prepare('UPDATE field_jobs SET checks = ? WHERE id = ?')
    .run(JSON.stringify([{ text: 'Photo of the tap', required: true, needs: 'photo', done: false, reading: null }]), job.id); // prettier-ignore
  await send(to, { do: 'finish' });
  await pullRelay(ctx, fetchImpl);
  expect(jobHelper(ctx, job.id)?.status).toBe('finished');
  expect(getFieldJob(ctx, job.id).status).toBe('planned');
  expect(listTasks(ctx).items[0]?.title).toContain('Check the visit that Pete finished');
  expect(listBills(ctx)).toHaveLength(0);
  expect(() => {
    takeHelperOff(ctx, job.id);
  }).toThrow('finished');
});
