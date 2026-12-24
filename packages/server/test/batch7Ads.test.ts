import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createContact, initWorkspace } from '@sam/core';
import { fakeAi } from '../../core/test/batch6FrontDesk.fakes.js';
import { tempDir } from '../../core/test/helpers.js';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { ONLY_A_PERSON } from '../src/publicApi/routes.js';
import { owner, teammate } from './kit.js';

const base64 = (text: string) => Buffer.from(text).toString('base64');
const plan = {
  ...{ service: 'google', name: 'Spring', goal: 'leads', pageUrl: 'https://shop.example/' },
  ...{ keywords: ['boiler'], currency: 'USD', daily: 5, startsOn: '2026-11-01', endsOn: null },
  ...{ headlines: ['Warm'], texts: ['Today'] },
};

describe('app API: ads, contract income, data files and designs', () => {
  it('plans, hands over and counts an ad campaign', async () => {
    const { ok, call } = await owner({
      model: fakeAi(() => ({ headlines: ['Warm home'], texts: ['Today'] })).model,
    });
    const { id } = await ok<{ id: string }>('saveAdPlan', { plan });
    expect(await ok('saveAdPlan', { id, plan: { ...plan, name: 'Spring 2' } })).toMatchObject({
      ...{ id, tag: 'spring' },
    });
    expect(await ok('adHandover', { id })).toMatchObject({ file: { name: 'google-spring.csv' } });
    expect(
      await ok('suggestAdTexts', { service: 'google', goal: 'leads', about: 'Boilers' }),
    ).toMatchObject({ headlines: ['Warm home'] });
    const data = base64('Day,Campaign,Cost,Currency\n2026-11-02,Spring 2,3.00,USD\n');
    const report = { service: 'google', data };
    expect(await ok('readAdReport', report)).toMatchObject({ needs: [] });
    expect(await ok('saveAdReport', report)).toMatchObject({ campaigns: 1 });
    expect(await ok('adPlans')).toMatchObject({
      companies: { google: { name: 'Google Ads' } },
      plans: [{ name: 'Spring 2', results: { costCents: 300 } }],
    });
    expect(await ok('adCustomers')).toEqual({ customers: 0, leftOut: [] });
    expect((await call('exportAdCustomers', { conversion: 'New' })).status).toBe(409);
    await ok('deleteAdPlan', { id });
    expect(await ok('adPlans')).toMatchObject({ plans: [] });
    // A big report still arrives: more than the usual 1 MB.
    const big = base64(`Day,Campaign,Cost\n${'2026-11-02,A,1.00\n'.repeat(80_000)}`);
    expect(await ok('readAdReport', { service: 'google', data: big })).toMatchObject({
      needs: ['currency'],
    });
  });

  it('shows what contracts bring in', async () => {
    const { ok, call } = await owner();
    expect(await ok('incomeReport', { months: 3 })).toMatchObject({ months: [], noValue: 0 });
    expect(await ok('incomeBehind', { month: '2026-11', of: 'USD', what: 'end' })).toEqual([]);
    expect((await call('incomeReportFile', {})).status).toBe(409);
  });

  it('writes data to files on time, for the owner only', async () => {
    const root = join(tempDir('app'), 'sam');
    const workspace = initWorkspace(root, { name: 'Fern' });
    const folder = tempDir('warehouse');
    const { ctx, base, ok } = await owner({ workspace });
    createContact(ctx, { email: 'a@mail.example' });
    const settings = { folder, kinds: ['contacts'], mode: 'whole', every: 'hour', at: '00:00' };
    await ok('saveDataExport', { export: settings });
    const background = createBackground(ctx, { model: 'fake', chatModel: null, workspace });
    await background.runJob('dataFiles');
    expect(existsSync(join(folder, 'SAM data'))).toBe(false);
    ctx.db
      .prepare(
        "UPDATE workspace_meta SET value = json_set(value, '$.since', '2026-01-01T00:00:00.000Z') WHERE key = 'data_export'",
      )
      .run();
    await background.runJob('dataFiles');
    expect(readFileSync(join(folder, 'SAM data', 'contacts.csv'), 'utf8')).toContain('a@mail');
    expect(await ok('exportDataNow')).toMatchObject({ settings: { lastWrote: 'Contacts: 6' } });
    const member = await teammate(ctx, base, 'admin');
    expect(await member('dataExport')).toBe(403);
    expect(await member('saveDataExport', { export: null })).toBe(403);
    expect(await ok('saveDataExport', { export: null })).toMatchObject({ settings: null });
    for (const op of ['saveDataExport', 'exportDataNow']) {
      expect(NOT_IN_PRACTICE.has(op) && ONLY_A_PERSON.has(op)).toBe(true);
    }
    expect(ONLY_A_PERSON.has('exportAdCustomers')).toBe(true);
  });

  it('brings in a design', async () => {
    const page = () => Promise.resolve({ pages: 1, picture: 'YQ==' });
    const none = () => Promise.reject(new Error('not asked'));
    const { ok } = await owner({ readers: { pdf: none, picture: none, page } });
    expect(await ok('importDesign', { name: 'a.pdf', data: base64('%PDF-1.7') })).toMatchObject({
      pictures: [{ name: 'a.jpg' }],
    });
    expect(await ok('importDesign', { name: 'a.html', data: base64('<p>Hi</p>') })).toMatchObject({
      body: 'Hi',
    });
  });
});
