import { describe, expect, it, vi } from 'vitest';
import {
  createCompany,
  createContact,
  listNotifications,
  recordEvent,
  saveSettings,
  setUserAccess,
  type OutgoingEmail,
} from '@sam/core';
import { fakeAi } from '../../core/test/batch6FrontDesk.fakes.js';
import {
  fakeNet,
  GLEIF,
  HOUSE,
  HOUSE_KEY,
  houseCompany,
  LEI,
  leiRecord,
} from '../../core/test/batch7Companies.fakes.js';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { ONLY_A_PERSON } from '../src/publicApi/routes.js';
import { owner, teammate } from './kit.js';

// Nothing is looked up on the internet: every name is at one made-up public address.
vi.mock('node:dns/promises', () => {
  const lookup = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
  return { lookup, default: { lookup } };
});

const pages = () => ({
  [GLEIF]: { data: [leiRecord('Rose Bakery Ltd')] },
  [`${GLEIF}/${LEI}`]: { data: leiRecord('Rose Bakery Ltd') },
  [`${HOUSE}/advanced-search/companies`]: {
    items: [houseCompany({ company_name: 'NEW BAKERY LTD', company_number: '00000002' })],
  },
  'https://new.test/':
    '<title>New</title><p>We bake cakes for weddings.</p><p>Write to info@new.test</p>',
});

describe('app API: companies from open sources', () => {
  it('looks up, takes over, watches and tells the team', async () => {
    const net = fakeNet(pages());
    const { ctx, ok, call, base } = await owner({ fetch: net.deps.fetch });
    const { id } = createCompany(ctx, { name: 'Rose Bakery' });
    expect(await ok('lookUpCompany', { id, in: ['gleif'] })).toEqual({ choose: [], notes: [] });
    const { found } = await ok<{ found: { id: string; kind: string }[] }>('companyFacts', { id });
    const address = found.find((f) => f.kind === 'address')?.id ?? '';
    expect(await ok('takeCompanyFacts', { id, facts: [address] })).toMatchObject({
      kept: [{ label: 'Address', value: '4 Mill Lane, Leeds' }],
    });
    await ok('dropCompanyFact', { id: address });
    expect((await call('dropCompanyFact', { id: address })).status).toBe(404);
    await ok('watchCompany', { id, register: true, visits: true });

    const background = createBackground(ctx, {
      model: 'fake',
      chatModel: null,
      deps: { fetch: net.deps.fetch },
    });
    await background.runJob('companies');
    net.pages[`${GLEIF}/${LEI}`] = { data: leiRecord('Rose & Son Ltd') };
    ctx.db.prepare("UPDATE company_watches SET next_at = ''").run();
    await background.runJob('companies');
    expect(await ok('companyWatch', { id })).toMatchObject({
      signals: [{ kind: 'register', source: 'GLEIF' }],
    });
    const user = ctx.db
      .prepare("SELECT id FROM users WHERE role = 'owner'")
      .pluck()
      .get() as string;
    recordEvent(ctx, {
      type: 'company.watch_stopped',
      companyId: id,
      source: 'system',
      properties: { company: 'Rose Bakery', reason: 'It did not answer' },
    });
    const told = JSON.stringify(listNotifications(ctx, user));
    expect(told).toContain('Rose Bakery: Its name is now');
    expect(told).toContain('SAM stopped watching Rose Bakery');

    // Someone who sees only their own records can look up theirs, and no one else's.
    const kim = await teammate(ctx, base, 'staff');
    const kimId = ctx.db
      .prepare("SELECT id FROM users WHERE name = 'staff'")
      .pluck()
      .get() as string;
    setUserAccess(ctx, kimId, { sees: 'own', team: null });
    const theirs = createCompany(ctx, { name: 'Rose Bakery Two', ownerId: kimId }).id;
    expect(await kim('companyFacts', { id })).toBe(404);
    expect(await kim('lookUpCompany', { id, in: ['gleif'] })).toBe(404);
    const pick = { source: 'gleif', id: LEI };
    expect(await kim('lookUpCompany', { id: theirs, in: ['gleif'], pick })).toBe(200);
    expect(await kim('watchCompany', { id: theirs, register: true, visits: false })).toBe(200);
    expect(await kim('addProspects', { typed: 'X' })).toBe(403);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('lookUpCompany', { id, in: ['gleif'] })).toBe(403);
  });

  it('finds a company, reads it, and a person sends one message', async () => {
    const net = fakeNet(pages());
    const sent: OutgoingEmail[] = [];
    const email = {
      send: (m: OutgoingEmail) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'm' });
      },
    };
    const ai = fakeAi((s) =>
      s.includes('You describe')
        ? { claims: [{ says: 'They bake cakes.', page: 1, words: 'We bake cakes for weddings' }] }
        : { fits: 'They bake.', subject: 'Flour', message: 'Hello, may we send flour?' },
    );
    const { ctx, ok, call } = await owner({
      fetch: net.deps.fetch,
      model: ai.model,
      channels: { email },
    });
    saveSettings(ctx, {
      businessName: 'Mill',
      fromName: 'Mill',
      fromEmail: 'hello@flour.test',
      postalAddress: '1 Mill Lane, Leeds',
    });
    await ok('saveGoodCustomer', { text: 'Bakeries' });
    expect((await call('searchBusinesses', { town: 'Leeds' })).status).toBe(409);
    expect(await ok('saveHouseKey', { key: HOUSE_KEY })).toEqual({ hasKey: true });
    const { found } = await ok<{ found: { number: string; name: string }[] }>('searchBusinesses', {
      town: 'Leeds',
    });
    const [first] = found;
    await ok('addProspects', { picked: [{ number: first?.number, name: first?.name }] });
    await ok('addProspects', { typed: 'Other' });
    const { list } = await ok<{ list: { id: string; name: string }[] }>('findBusiness');
    const of = (name: string) => list.find((p) => p.name === name)?.id;
    await ok('removeProspect', { id: of('Other') });
    const id = of('NEW BAKERY LTD');
    await ok('updateProspect', { id, website: 'new.test' });
    expect(await ok('readProspect', { id })).toMatchObject({
      fits: 'They bake.',
      email: 'info@new.test',
    });
    expect(await ok('prospectToSam', { id })).toMatchObject({ sentAt: null });
    await ok('sendFirstMessage', { id, country: 'GB' });
    expect(sent.map((m) => m.to)).toEqual(['info@new.test']);
    // The key is never shown again, and is not in the activity log.
    expect(JSON.stringify(await ok('findBusiness'))).not.toContain(HOUSE_KEY);
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM audit_log').all())).not.toContain(
      HOUSE_KEY,
    );
    expect(await ok('saveHouseKey')).toEqual({ hasKey: false });
  });

  it('lists companies on the website, and keeps out what is not for programs or practice', async () => {
    const { ctx, ok } = await owner();
    const { id } = createCompany(ctx, { name: 'Rose Bakery' });
    createContact(ctx, { firstName: 'Ann', companyId: id });
    expect(await ok('companiesOnWebsite', { companyId: id, days: 7 })).toMatchObject({
      companies: [],
    });
    expect(await ok('companiesOnWebsite')).toMatchObject({
      nameless: expect.any(Number) as number,
    });
    expect(ONLY_A_PERSON.has('sendFirstMessage')).toBe(true);
    for (const op of ['saveHouseKey', 'lookUpCompany', 'searchBusinesses', 'readProspect']) {
      expect(NOT_IN_PRACTICE.has(op)).toBe(true);
    }
  });
});
