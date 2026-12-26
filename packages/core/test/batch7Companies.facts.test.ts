import { describe, expect, it } from 'vitest';
import {
  companyFacts,
  createCompany,
  dropCompanyFact,
  getCompany,
  lookUpCompany,
  mergeCompanies,
  registeredAs,
  saveHouseKey,
  searchHouse,
  takeCompanyFacts,
} from '../src/index.js';
import { isGeneralAddress, readCompanySite, withoutPeople } from '../src/companies/ownSite.js';
import {
  fakeNet,
  GLEIF,
  HOUSE,
  HOUSE_KEY,
  houseCompany,
  LEI,
  leiRecord,
  ROSE_CONTACT,
  ROSE_HOME,
} from './batch7Companies.fakes.js';
import { makeCtx } from './helpers.js';

const rose = {
  'https://rosebakery.test/': ROSE_HOME,
  'https://rosebakery.test/contact': ROSE_CONTACT,
};

describe('a company on its own website', () => {
  it('gives the business details, and nothing of its people', async () => {
    const net = fakeNet(rose);
    const site = await readCompanySite('rosebakery.test', net.deps);
    expect(site.facts).toEqual({
      name: 'Rose Bakery Ltd',
      phone: '+441134960000',
      email: 'info@rosebakery.test',
      address: '4 Mill Lane, Leeds',
      postcode: 'LS1 4AB',
      country: 'United Kingdom',
    });
    expect(net.asked.map((a) => a.url)).toEqual([
      'https://rosebakery.test/robots.txt',
      'https://rosebakery.test/',
      'https://rosebakery.test/contact',
    ]);
    const all = JSON.stringify(site);
    expect(all).not.toContain('rosie@');
    expect(all).not.toContain('Private');
    expect(all).not.toContain('900123');
  });

  it('respects robots.txt', async () => {
    const no = fakeNet({
      ...rose,
      'https://rosebakery.test/robots.txt': 'User-agent: *\nDisallow: /',
    });
    await expect(readCompanySite('rosebakery.test', no.deps)).rejects.toThrow('robots.txt');
    expect(no.asked).toHaveLength(1);
    const partly = fakeNet({
      ...rose,
      'https://rosebakery.test/robots.txt': 'User-agent: SAM-Company-Look\nDisallow: /contact',
    });
    const site = await readCompanySite('rosebakery.test', partly.deps);
    expect(site.facts.email).toBeUndefined();
    const broken = fakeNet({ ...rose, 'https://rosebakery.test/robots.txt': 500 });
    await expect(readCompanySite('rosebakery.test', broken.deps)).rejects.toThrow('Try again');
  });

  it('takes a phone link only when there is one number, and survives odd pages', async () => {
    const page = (body: string) =>
      fakeNet({ 'https://a.test/': `<html><body>${body}</body></html>` }).deps;
    const one = '<a href="tel:+44%20113%20496%200001">Ring</a>';
    expect((await readCompanySite('a.test', page(one + one))).facts).toEqual({
      phone: '+441134960001',
    });
    const two = `${one}<a href='tel:+441134960002'>Ann</a><a href="tel:%E0%A4%A">x</a>`;
    expect((await readCompanySite('a.test', page(two))).facts).toEqual({});
    const odd = `<script type="application/ld+json">{broken</script>
      <script type="application/ld+json">[1,null,{"@type":"Organization","email":["mailto:sales@a.test"],"address":"1 High Street, York"}]</script>
      <script type="application/ld+json">{"@type":"WebPage","publisher":{"@type":"Organization","legalName":"A &amp; Co","address":{"addressCountry":{"name":"Ireland"}}}}</script>`;
    expect((await readCompanySite('a.test', page(odd))).facts).toEqual({
      name: 'A & Co',
      email: 'sales@a.test',
      address: '1 High Street, York',
      country: 'Ireland',
    });
  });

  it('says when a website does not open', async () => {
    await expect(readCompanySite('gone.test', fakeNet({}).deps)).rejects.toThrow(
      'did not show a page',
    );
    const down = {
      ...fakeNet({}).deps,
      fetch: () => Promise.reject(new Error('down')),
    };
    await expect(readCompanySite('gone.test', down)).rejects.toThrow('could not be reached');
  });

  it('knows a general address from a person’s', () => {
    expect(isGeneralAddress('info@a.test')).toBe(true);
    expect(isGeneralAddress('Contact-Us@a.test')).toBe(true);
    expect(isGeneralAddress('ann@a.test')).toBe(false);
    expect(withoutPeople('Ring Ann on +44 7700 900123 or ann@a.test in 2026')).toBe(
      'Ring Ann on or in 2026',
    );
  });
});

describe('looking a company up', () => {
  it('shows what each source says, changes nothing, and takes over what is ticked', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose Bakery', domain: 'rosebakery.test' });
    expect(companyFacts(ctx, id)).toMatchObject({
      sends: { name: 'Rose Bakery', website: 'rosebakery.test' },
      hasHouseKey: false,
      found: [],
    });
    const net = fakeNet({
      ...rose,
      [GLEIF]: { data: [leiRecord('ROSE BAKERY LTD')] },
      [`${GLEIF}/${LEI}`]: { data: leiRecord('ROSE BAKERY LTD') },
      [`${HOUSE}/search/companies`]: {
        items: [
          { title: 'ROSE BAKERY LTD', company_number: '01234567', company_status: 'active' },
          { title: 'ROSE BAKERIES LTD', company_number: '07654321', company_status: 'active' },
        ],
      },
      [`${HOUSE}/company/01234567`]: houseCompany(),
    });
    saveHouseKey(ctx, HOUSE_KEY);
    const out = await lookUpCompany(
      ctx,
      { id, in: ['gleif', 'companies_house', 'website'] },
      net.deps,
    );
    expect(out).toEqual({ choose: [], notes: [] });
    const [first] = net.asked;
    expect(new URL(first?.url ?? '').searchParams.get('filter[entity.legalName]')).toBe(
      'Rose Bakery',
    );
    const toHouse = net.asked.find((a) => a.url.startsWith(HOUSE));
    expect(toHouse?.headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`${HOUSE_KEY}:`).toString('base64')}`,
    );
    const { found } = companyFacts(ctx, id);
    expect(getCompany(ctx, id)).toMatchObject({ name: 'Rose Bakery', postcode: null });
    const of = (label: string, source: string) =>
      found.find((f) => f.label === label && f.source === source);
    expect(of('Industry', 'Companies House')?.value).toBe('Bakeries');
    expect(of('In the register as', 'GLEIF')?.value).toBe('Active');
    expect(of('General email', 'Their own website')?.sourceUrl).toBe('https://rosebakery.test/');
    const ids = [
      of('Postcode', 'GLEIF'),
      of('Country', 'Companies House'),
      of('General phone', 'Their own website'),
    ].map((f) => f?.id ?? '');
    const after = takeCompanyFacts(ctx, { id, facts: ids });
    expect(getCompany(ctx, id)).toMatchObject({
      name: 'Rose Bakery',
      postcode: 'LS1 4AB',
      country: 'United Kingdom',
    });
    expect(after.kept.map((k) => [k.label, k.value])).toEqual([['General phone', '+441134960000']]);
    expect(after.found.find((f) => f.kind === 'phone')?.has).toBe('+441134960000');

    // Later the website says something else: what was taken over stays until a person changes it.
    net.pages['https://rosebakery.test/'] = ROSE_HOME.replace('496 0000', '496 0009');
    await lookUpCompany(ctx, { id, in: ['website', 'gleif'] }, net.deps);
    const later = companyFacts(ctx, id);
    expect(later.kept[0]?.value).toBe('+441134960000');
    expect(later.found.find((f) => f.kind === 'phone')?.value).toBe('+441134960009');
    // The number is known by now, so nothing is searched for by name.
    expect(net.asked.at(-1)?.url).toBe(`${GLEIF}/${LEI}`);
    dropCompanyFact(ctx, later.kept[0]?.id ?? '');
    expect(companyFacts(ctx, id).kept).toEqual([]);
    expect(() => {
      dropCompanyFact(ctx, 'none');
    }).toThrow('not found');
  });

  it('asks which one it is when that is not clear', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose' });
    const other = 'A'.repeat(20);
    const net = fakeNet({
      [GLEIF]: {
        data: [
          leiRecord('Rose Ltd'),
          leiRecord('Rose', { registeredAs: null }, other),
          leiRecord('Rosie Rose', { category: 'SOLE_PROPRIETOR' }),
        ],
      },
      [`${GLEIF}/${other}`]: {
        data: leiRecord('Rose', { registeredAs: null, status: null, legalAddress: {} }, other),
      },
    });
    const out = await lookUpCompany(ctx, { id, in: ['gleif', 'website'] }, net.deps);
    expect(out.choose.map((c) => c.name)).toEqual(['Rose Ltd', 'Rose']);
    expect(out.notes).toEqual([
      'SAM does not know their website. Add its address under Edit first.',
    ]);
    expect(companyFacts(ctx, id).found).toEqual([]);
    await lookUpCompany(ctx, { id, in: ['gleif'], pick: { source: 'gleif', id: other } }, net.deps);
    expect(companyFacts(ctx, id).found.map((f) => [f.kind, f.value])).toEqual([
      ['name', 'Rose'],
      ['lei', other],
      ['status', 'Unknown'],
    ]);
  });

  it('says in plain words what did not work, and goes on with the rest', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose Bakery', domain: 'plain.test' });
    const net = fakeNet({
      [GLEIF]: { data: [] },
      'https://plain.test/': '<p>Hello there, all of you</p>',
    });
    const all = { id, in: ['gleif', 'companies_house', 'website'] };
    expect((await lookUpCompany(ctx, all, net.deps)).notes).toEqual([
      'GLEIF has no company with a name like this.',
      'Companies House: Add your own free key for Companies House first.',
      'Their website does not give company details in a way SAM can be sure of.',
    ]);
    saveHouseKey(ctx, HOUSE_KEY);
    net.pages[GLEIF] = 'not json';
    net.pages[`${HOUSE}/search/companies`] = 401;
    const { notes } = await lookUpCompany(ctx, all, net.deps);
    expect(notes[0]).toContain('sent an answer SAM can’t read');
    expect(notes[1]).toContain('did not accept the key');
    expect(await searchHouse(ctx, { town: 'Leeds' }, net.deps)).toEqual([]);
    expect(await registeredAs(ctx, 'gleif', LEI, net.deps)).toBeNull();
    expect(saveHouseKey(ctx, '')).toEqual({ hasKey: false });
    expect(() => saveHouseKey(ctx, 'too short')).toThrow('API key');
  });

  it('takes one of each detail, and only of this company', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose Bakery', domain: 'rosebakery.test' });
    const net = fakeNet({ ...rose, [GLEIF]: { data: [leiRecord('Rose Bakery Ltd')] } });
    await lookUpCompany(ctx, { id, in: ['gleif', 'website'] }, net.deps);
    const names = companyFacts(ctx, id).found.filter((f) => f.kind === 'name');
    expect(names).toHaveLength(2);
    expect(() => takeCompanyFacts(ctx, { id, facts: names.map((n) => n.id) })).toThrow(
      'one of each',
    );
    expect(() => takeCompanyFacts(ctx, { id, facts: ['x'] })).toThrow('not found');

    const twin = createCompany(ctx, { name: 'Rose B' }).id;
    mergeCompanies(ctx, twin, id);
    expect(companyFacts(ctx, twin).found.length).toBeGreaterThan(2);
  });
});
