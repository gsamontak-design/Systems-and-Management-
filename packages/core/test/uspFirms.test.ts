import { describe, expect, it } from 'vitest';
import {
  addProspects,
  companyFacts,
  createCompany,
  findBusiness,
  getCompany,
  prospectToSam,
  saveMapSearch,
  searchBusinesses,
} from '../src/index.js';
import { KINDS_ELSEWHERE, KINDS_OF_BUSINESS } from '../src/companies/kinds.js';
import { fakeNet } from './batch7Companies.fakes.js';
import { makeCtx } from './helpers.js';

const TOWN = 'https://nominatim.openstreetmap.org/search';
const MAP = 'https://overpass-api.de/api/interpreter';
const FRANCE = 'https://recherche-entreprises.api.gouv.fr/search';
const boise = [
  {
    display_name: 'Boise, Idaho, United States',
    boundingbox: ['43.5', '43.7', '-116.4', '-116.1'],
  },
];
const plumber = (i: number, tags: Record<string, string> = {}) => ({
  type: 'node',
  id: i,
  lat: 43.6,
  lon: -116.2,
  tags: { name: `Plumber ${String(i)}`, craft: 'plumber', ...tags },
});
const search = { where: 'map', country: 'US', town: 'Boise', kind: '43220' };

describe('companies on the open map', () => {
  it('finds plumbers in a US city and puts one in SAM with its source', async () => {
    const ctx = makeCtx();
    createCompany(ctx, { name: 'Plumber 2' });
    const net = fakeNet({
      [TOWN]: boise,
      [MAP]: {
        elements: [
          ...Array.from({ length: 21 }, (_, i) => plumber(i)),
          plumber(99, {
            name: 'Ace Plumbing',
            website: 'aceplumbing.test',
            phone: '+1 208 555 0100;+1 208 555 0101',
            email: 'info@aceplumbing.test',
            'addr:housenumber': '12',
            'addr:street': 'Main Street',
            'addr:city': 'Boise',
            'addr:postcode': '83702',
          }),
          plumber(100, { name: 'ace plumbing' }),
          plumber(101, {
            name: 'Bob',
            'contact:website': 'https://www.facebook.com/bob',
            email: 'bob@gmail.com',
          }),
          plumber(102, { name: 'Odd', website: 'ftp://x' }),
          { type: 'way', id: 7 },
        ],
      },
    });
    const { found, more, place } = await searchBusinesses(ctx, search, net.deps);
    expect({ more, place, n: found.length }).toEqual({
      more: false,
      place: 'Boise, Idaho, United States',
      n: 24,
    });
    // Only the town goes to one service, and the kind to the other.
    expect(new URL(net.asked[0]?.url ?? '').searchParams.get('q')).toBe('Boise');
    const asked = new URL(net.asked[1]?.url ?? '').searchParams.get('data');
    expect(asked).toContain('nwr["craft"="plumber"]["name"](43.5,-116.4,43.7,-116.1);');
    expect(asked).toContain('"plumb"');
    expect(found[0]).toEqual({
      source: 'map',
      number: 'node/99',
      url: 'https://www.openstreetmap.org/node/99',
      name: 'Ace Plumbing',
      address: '12 Main Street, Boise',
      postcode: '83702',
      country: 'United States',
      industry: 'Plumbers and heating engineers',
      website: 'https://aceplumbing.test/',
      phone: '+1 208 555 0100',
      email: 'info@aceplumbing.test',
      skip: null,
    });
    expect(found.find((f) => f.name === 'Plumber 2')?.skip).toBe('already in SAM');
    expect(found.find((f) => f.name === 'Bob')).toMatchObject({ website: null, email: null });

    const { url: _, skip: __, ...ace } = found[0] ?? { url: '', skip: null };
    expect(addProspects(ctx, { picked: [ace] }).added).toBe(1);
    const [p] = findBusiness(ctx).list;
    expect(p).toMatchObject({ source: 'map', email: 'info@aceplumbing.test' });
    const { companyId } = prospectToSam(ctx, p?.id ?? '');
    expect(getCompany(ctx, companyId ?? '')).toMatchObject({
      domain: 'aceplumbing.test',
      country: 'United States',
    });
    expect(
      companyFacts(ctx, companyId ?? '')
        .found.filter((f) => f.source === 'OpenStreetMap')
        .map((f) => f.kind)
        .sort(),
    ).toEqual(['address', 'email', 'phone']);
  });

  it('keeps what is typed out of the question, and asks for enough', async () => {
    const ctx = makeCtx();
    const net = fakeNet({ [TOWN]: boise, [MAP]: { elements: [] } });
    const ask = (over: object) => searchBusinesses(ctx, { ...search, ...over }, net.deps);
    await expect(ask({ country: '' })).rejects.toThrow('Choose a country');
    await expect(ask({ town: '', words: 'rose' })).rejects.toThrow('Type a town');
    await expect(ask({ kind: '', words: '"]' })).rejects.toThrow('kind of business');
    expect(net.asked).toEqual([]);
    await ask({ kind: '', words: 'Joe"];out;' });
    const asked = new URL(net.asked[1]?.url ?? '').searchParams.get('data');
    expect(asked).toContain('nwr["name"~"Joe.out.",i][~"^(shop|craft|office)$"~"."](');
  });

  it('says when the place is unknown or too large, or the map is busy', async () => {
    const ctx = makeCtx();
    const net = fakeNet({ [TOWN]: [], [MAP]: 'a page' });
    const ask = () => searchBusinesses(ctx, search, net.deps);
    expect(await ask()).toEqual({ found: [], more: false, place: null });
    net.pages[TOWN] = [{ display_name: 'Texas', boundingbox: [25, 36, -106, -93] }];
    await expect(ask()).rejects.toThrow('Texas is too large');
    net.pages[TOWN] = boise;
    await expect(ask()).rejects.toThrow('can’t read');
    net.pages[MAP] = { elements: [], remark: 'runtime error: Query timed out' };
    await expect(ask()).rejects.toThrow('busy');
    net.pages[MAP] = 504;
    await expect(ask()).rejects.toThrow('504');
  });

  it('asks the free server ten times a day, and another one as often as needed', async () => {
    const ctx = makeCtx();
    const own = 'https://maps.test/api';
    const net = fakeNet({ [TOWN]: boise, [MAP]: { elements: [] }, [own]: { elements: [] } });
    const ask = () => searchBusinesses(ctx, search, net.deps);
    for (let i = 0; i < 10; i++) await ask();
    await expect(ask()).rejects.toThrow('10 searches a day');
    expect(() => saveMapSearch(ctx, 'http://maps.test')).toThrow('https');
    expect(saveMapSearch(ctx, own)).toEqual({ url: own });
    expect(findBusiness(ctx).mapServer).toBe(own);
    await ask();
    expect(net.asked.at(-1)?.url).toContain(own);
    saveMapSearch(ctx, '');
    expect(findBusiness(ctx).mapServer).toBeNull();
  });
});

describe('the French register', () => {
  const firm = (siren: string, nature: string, over = {}) => ({
    siren,
    nom_complet: `FIRME ${siren}`,
    nature_juridique: nature,
    siege: { adresse: '19 RUE DE LA POSTE 31700 CORNEBARRIEU', code_postal: '31700' },
    ...over,
  });
  it('finds firms, without people in business alone', async () => {
    const ctx = makeCtx();
    const net = fakeNet({
      [FRANCE]: {
        results: [
          firm('123456789', '5710'),
          firm('223456789', '1000'),
          firm('323456789', '5499', { siege: null }),
        ],
      },
    });
    const ask = (over: object) => searchBusinesses(ctx, { where: 'france', ...over }, net.deps);
    const { found } = await ask({ town: '31700', kind: '10710' });
    expect(Object.fromEntries(new URL(net.asked[0]?.url ?? '').searchParams)).toMatchObject({
      code_postal: '31700',
      activite_principale: '10.71C',
      est_entrepreneur_individuel: 'false',
      include: 'siege',
    });
    expect(found.map((f) => [f.number, f.address, f.industry])).toEqual([
      ['123456789', '19 RUE DE LA POSTE, CORNEBARRIEU', 'Bakeries'],
      ['323456789', null, 'Bakeries'],
    ]);
    expect(found[0]?.url).toBe('https://annuaire-entreprises.data.gouv.fr/entreprise/123456789');
    await ask({ town: 'Toulouse', words: 'pain' });
    expect(new URL(net.asked[1]?.url ?? '').searchParams.get('q')).toBe('pain Toulouse');

    const { url: _, skip: __, ...first } = found[0] ?? { url: '', skip: null };
    addProspects(ctx, { picked: [first] });
    const p = prospectToSam(ctx, findBusiness(ctx).list[0]?.id ?? '');
    const facts = companyFacts(ctx, p.companyId ?? '').found;
    expect(facts.map((f) => [f.kind, f.source])).toContainEqual(['number', 'The French register']);
    expect((await ask({ town: '31700' })).found[0]?.skip).toBe('already in SAM');
  });

  it('knows every kind of business in the other lists too', () => {
    expect(Object.keys(KINDS_ELSEWHERE).sort()).toEqual(Object.keys(KINDS_OF_BUSINESS).sort());
  });
});
