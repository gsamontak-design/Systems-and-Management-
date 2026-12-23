import { afterAll, beforeAll, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(async () => {
  await h.close();
});
const button = (name: string) => h.page.getByRole('button', { name, exact: true });
const file = (name: string, text: string) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(text),
});

it('moves in from HubSpot after a look, and undoes it', async () => {
  const { page, see } = h;
  await h.go('move-in', 'Move in from another program');
  // Several files at once; the harness only types one.
  await page
    .getByLabel('Files from HubSpot')
    .setInputFiles([
      file(
        'people.csv',
        'Record ID,First Name,Email,Create Date,Unsubscribed from all email,Contact owner\n1,Ann,ann@moved.example,2023-02-01 09:30,true,Sam\n2,,,2023-02-01 09:30,,\n',
      ),
      file(
        'deals.csv',
        'Record ID,Deal Name,Deal Stage,Pipeline,Amount,Associated Contact IDs\n9,Windows,Offer sent,Shop fitting,300,1\n',
      ),
      file('photo.csv', 'a,b\n1,2\n'),
    ] as never);
  await button('See what would happen').click();
  await see('What would happen (nothing saved yet)');
  await see(/New: 1 person, 0 companies, 1 deal/);
  await see('Not recognised');
  await see('Contact owner');
  await see(/people.csv, line 3/);
  await h.shot('move-in');
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThan(400);
  await h.shot('move-in-phone');
  await page.setViewportSize({ width: 1400, height: 900 });
  await button('Move in').click();
  await see('Moved in');
  await see('Earlier moves');
  await button('Undo this move').click();
  await see('Taken out: 2. Kept because it was changed or used since: 0.');
  await see('Undone');
  await h.shot('move-in-done');
  expect(h.errors).toEqual([]);
});
