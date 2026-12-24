import { beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
});

/** These files are part of circles of imports: each must also work when it is the first one read. */
it.each([
  ['marketing/socialNetworks', () => import('../src/marketing/socialNetworks.js')],
  ['marketing/socialPublish', () => import('../src/marketing/socialPublish.js')],
  ['marketing/leadForms', () => import('../src/marketing/leadForms.js')],
  ['marketing/adLists', () => import('../src/marketing/adLists.js')],
  ['channels/socialInbox', () => import('../src/channels/socialInbox.js')],
  ['connections/outsideCall', () => import('../src/connections/outsideCall.js')],
  ['service/reviewAnswers', () => import('../src/service/reviewAnswers.js')],
])('%s can be read on its own', async (_name, read) => {
  expect(Object.values(await read())).not.toContain(undefined);
});
