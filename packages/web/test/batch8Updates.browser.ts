import { afterAll, beforeAll, expect, it } from 'vitest';
import { ADDRESS, describeUpdate, pretendApp, ZIP } from '../../server/test/batch8Updates.kit.js';
import { startHarness, type Harness } from './harness.js';

/** Which SAM this is, installing a newer one, and opening it from the disk image (batch 8, part I). */
let h: Harness;
const pretend = pretendApp();
const { parts } = pretend;
beforeAll(async () => {
  h = await startHarness({ updates: parts });
}, 120_000);
afterAll(async () => {
  await h.close();
}, 60_000);
const button = (name: string | RegExp) => h.page.getByRole('button', { name });
const file = (name: string, buffer: Buffer) => ({
  name,
  mimeType: 'application/octet-stream',
  buffer,
});
const phone = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 800 });
  expect(await h.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.shot(name);
  await h.page.setViewportSize({ width: 1400, height: 900 });
};

it('takes a new SAM from the two files, waits after Later, and installs on a click', async () => {
  const { page, see } = h;
  await h.go('updates', 'Updates');
  await see('SAM 2026.12.1');
  await see('The first one');
  await see(/SAM does not look anywhere/);
  await h.shot('updates-empty');
  await phone('updates-empty-phone');

  const choose = page.getByLabel('The two files');
  const zip = file('SAM-2026.12.24-arm64.zip', ZIP);
  await choose.setInputFiles(zip);
  await see(/Choose both files at once/);
  const changed = describeUpdate().replace('calmer', 'louder');
  await choose.setInputFiles([zip, file('SAM-arm64.json', Buffer.from(changed))]);
  await see(/does not come from SAM’s maker/);
  await choose.setInputFiles([zip, file('SAM-arm64.json', Buffer.from(describeUpdate()))]);
  await page.getByRole('heading', { name: 'SAM 2026.12.24 is ready' }).waitFor();
  await see('A calmer inbox');
  await h.shot('updates-ready');

  // On every other screen until Later.
  await h.go('copies', 'Copies and old data');
  await see('SAM 2026.12.24 is ready.');
  await h.shot('updates-banner');
  await page.getByRole('link', { name: 'See what is new and install it' }).click();
  await button('Later').click();
  await see('You chose Later. It waits here.');
  await h.go('copies', 'Copies and old data');
  await page.waitForTimeout(300);
  expect(await page.getByText('See what is new and install it').count()).toBe(0);

  await h.go('updates', 'Updates');
  await button('Install now').click();
  await see(/SAM closes now and opens again by itself/);
  await h.shot('updates-installing');
  expect(pretend.did.helper?.args[0]).toBe(pretend.app);
  expect(h.errors).toEqual([]);
});

it('tells who opened SAM from the disk image to move it first', async () => {
  const { page, see } = h;
  if (parts.app === null) throw new Error('no app');
  const { path } = parts.app;
  parts.app.path = '/private/var/folders/x/AppTranslocation/1/d/SAM.app';
  await page.evaluate(() => {
    window.location.reload();
  });
  await see('Move SAM to Applications first.');
  await h.shot('updates-move');
  await phone('updates-move-phone');
  parts.app.path = path;
  expect(h.errors).toEqual([]);
});

it('with an address: looks when asked, and downloads by itself only when ticked', async () => {
  await h.close();
  const other = pretendApp({ address: ADDRESS });
  other.world.web.set(ADDRESS, () => new Response(describeUpdate({ build: '202612010900' })));
  h = await startHarness({ updates: other.parts });
  await h.go('updates', 'Updates');
  await button('Look now').click();
  await h.see('You have the newest SAM.');
  const tick = h.page.getByLabel('Download by itself, ask before installing');
  await tick.check();
  other.world.web.set(ADDRESS, () => new Response(describeUpdate()));
  await button('Look now').click();
  await h.see(/Download: 1 MB/);
  await h.shot('updates-look');
  expect(other.did.helper).toBeNull();
  expect(h.errors).toEqual([]);
}, 120_000);
