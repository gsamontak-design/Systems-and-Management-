import { afterAll, expect, it } from 'vitest';
import { joinPartner, pullRelay, runPartners, saveRelayConnection, saveSettings } from '@sam/core';
import { makeCtx } from '../../core/test/helpers.js';
import { appWithRelay } from './batch5Relay.kit.js';

let stop: () => Promise<void> = () => Promise.resolve();
afterAll(() => stop());

it('another SAM reaches this one through its relay, sealed on the way', async () => {
  const k = await appWithRelay();
  stop = () => k.app.stop();
  const made = await k.call<{ code: string }>('invitePartner', { firm: { name: 'The shop' } });
  expect(await k.call('readPartnerCode', { code: made.code })).toEqual({ name: 'Bloom' });
  const other = makeCtx();
  saveSettings(other, {
    ...{ businessName: 'Rosen', fromName: 'Rosen' },
    ...{ fromEmail: 'hi@rosen.example', postalAddress: '2 Farm Lane' },
  });
  saveRelayConnection(other, {
    url: 'https://rosen.example',
    siteId: 'r'.repeat(16),
    pullKey: 'k'.repeat(32),
  });
  // The clock of the test's own books stands still, in the past.
  const mine = joinPartner({ ...other, now: () => new Date() }, { code: made.code });
  await runPartners(other, { fetch: k.net, lookup: () => Promise.resolve(['93.184.216.34']) });
  expect(k.seen.at(-1)?.body).not.toContain('Rosen');
  await pullRelay(k.ctx, k.net);
  const work = await k.call<{ partners: { id: string; status: string; check: string }[] }>(
    'partnerWork',
  );
  expect(work.partners).toMatchObject([{ name: 'Rosen', status: 'asked', check: mine.check }]);
  const id = work.partners[0]?.id ?? '';
  expect(await k.call('acceptPartner', { id })).toMatchObject({ status: 'active' });
  expect(await k.call('stopPartner', { id })).toMatchObject({ status: 'stopped' });
  for (const op of ['acceptPartnerOrder', 'declinePartnerOrder', 'partnerDeliveryArrived']) {
    await expect(k.call(op, { id: 'nothing' })).rejects.toThrow(/not found/i);
  }
});
