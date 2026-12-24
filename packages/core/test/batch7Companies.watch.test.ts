import { describe, expect, it } from 'vitest';
import {
  checkWatchedCompanies,
  companiesOnWebsite,
  companyWatch,
  createCompany,
  createContact,
  hasWatchDue,
  linkVisitor,
  listConnectables,
  lookUpCompany,
  mergeCompanies,
  receiveVisit,
  recordEvent,
  saveHouseKey,
  updateContact,
  watchCompany,
  type Ctx,
} from '../src/index.js';
import { MORE_EVENTS } from '../src/ai/recipes.js';
import { pageLines } from '../src/companies/watch.js';
import {
  fakeNet,
  GLEIF,
  HOUSE,
  HOUSE_KEY,
  houseCompany,
  LEI,
  leiRecord,
} from './batch7Companies.fakes.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;
const VISITOR = 'visitor-0123456789';
const visit = (ctx: Ctx, path: string, key: string, visitor = VISITOR) => {
  receiveVisit(
    ctx,
    { visitor, url: `https://mine.test${path}?token=secret`, title: `Page ${path}` },
    { key, at: ctx.now() },
  );
};
const filing = (id: string, category: string, date: string | null = '2026-12-01') => ({
  transaction_id: id,
  category,
  date,
  description: 'appoint-person-director-company-with-name',
});

async function watched() {
  const ctx = makeCtx();
  const { id } = createCompany(ctx, { name: 'Rose Bakery' });
  const net = fakeNet({
    [`${HOUSE}/search/companies`]: {
      items: [{ title: 'Rose Bakery Ltd', company_number: '01234567', company_status: 'active' }],
    },
    [`${HOUSE}/company/01234567`]: houseCompany(),
    [`${HOUSE}/company/01234567/filing-history`]: { items: [filing('f1', 'accounts')] },
    'https://rosebakery.test/news':
      '<p>We bake bread for cafés.</p><p>Ann Smith: ann@rosebakery.test, 0113 496 0000</p>',
  });
  saveHouseKey(ctx, HOUSE_KEY);
  await lookUpCompany(ctx, { id, in: ['companies_house'] }, net.deps);
  return { ctx, id, net };
}

describe('watching a company', () => {
  it('remembers how things are first, then says what changed, once a day at most', async () => {
    const { ctx, id, net } = await watched();
    expect(companyWatch(ctx, id)).toEqual({ watch: null, signals: [], inRegister: true });
    expect(hasWatchDue(ctx)).toBe(false);
    watchCompany(ctx, { id, register: true, page: 'rosebakery.test/news', visits: false });
    expect(await checkWatchedCompanies(ctx, net.deps)).toBe(1);
    expect(companyWatch(ctx, id).signals).toEqual([]);
    // Not again on the same day, also not after changing what is watched.
    watchCompany(ctx, { id, register: true, page: 'rosebakery.test/news', visits: true });
    ctx.advance(DAY / 2);
    expect(await checkWatchedCompanies(ctx, net.deps)).toBe(0);

    const person = createContact(ctx, { firstName: 'Ann', email: 'ann@a.test', companyId: id });
    net.pages[`${HOUSE}/company/01234567`] = houseCompany({
      company_name: 'ROSE & SON LTD',
      company_status: 'liquidation',
      registered_office_address: null,
    });
    net.pages[`${HOUSE}/company/01234567/filing-history`] = {
      items: [filing('f3', 'officers'), filing('f2', 'other', null), filing('f1', 'accounts')],
    };
    net.pages['https://rosebakery.test/news'] =
      '<p>We bake bread for cafés.</p><p>We are looking for a second shop.</p>';
    ctx.advance(DAY / 2);
    expect(await checkWatchedCompanies(ctx, net.deps)).toBe(1);
    const { signals } = companyWatch(ctx, id);
    expect(signals.map((s) => s.says).sort()).toEqual([
      'It sent in a change of directors (1 Dec 2026).',
      'It sent in a document.',
      'Its address is now not given. It was 4 Mill Lane, Leeds, LS1 4AB.',
      'Its name is now “ROSE & SON LTD”. It was “ROSE BAKERY LTD”.',
      'The page you named has something new.',
      'The register now says “Liquidation”. It said “Active”.',
    ]);
    expect(signals.find((s) => s.kind === 'page')).toMatchObject({
      lines: ['We are looking for a second shop.'],
      source: 'rosebakery.test',
      url: 'https://rosebakery.test/news',
    });
    // An automation that starts on it runs with the person there.
    const row = ctx.db
      .prepare("SELECT DISTINCT contact_id FROM events WHERE type = 'company.signal'")
      .pluck()
      .all();
    expect(row).toEqual([person.id]);

    net.pages['https://rosebakery.test/news'] = '<p>We bake bread for cafés.</p>';
    ctx.advance(DAY);
    await checkWatchedCompanies(ctx, net.deps);
    expect(companyWatch(ctx, id).signals[0]?.says).toBe(
      'Something was taken off the page you named.',
    );
    ctx.advance(DAY);
    await checkWatchedCompanies(ctx, net.deps);
    expect(companyWatch(ctx, id).signals).toHaveLength(7);
  });

  it('stops by itself after failing five times, and starts again when asked', async () => {
    const { ctx, id, net } = await watched();
    net.pages['https://rosebakery.test/news'] = 500;
    net.pages[`${HOUSE}/company/01234567`] = 404;
    watchCompany(ctx, { id, register: true, page: 'https://rosebakery.test/news', visits: false });
    for (let day = 0; day < 6; day += 1) {
      await checkWatchedCompanies(ctx, net.deps);
      ctx.advance(DAY);
    }
    const { watch } = companyWatch(ctx, id);
    expect(watch?.stoppedAt).not.toBeNull();
    expect(watch?.problem).toBe(
      'The register has no entry for it any more. rosebakery.test did not show the page',
    );
    expect(hasWatchDue(ctx)).toBe(false);
    expect(
      ctx.db
        .prepare("SELECT count(*) FROM events WHERE type = 'company.watch_stopped'")
        .pluck()
        .get(),
    ).toBe(1);
    watchCompany(ctx, { id, register: false, page: 'https://rosebakery.test/news', visits: false });
    expect(companyWatch(ctx, id).watch).toMatchObject({ stoppedAt: null, problem: null });
    expect(
      await checkWatchedCompanies(ctx, {
        ...net.deps,
        fetch: () => Promise.reject(new Error('x')),
      }),
    ).toBe(1);
    expect(companyWatch(ctx, id).watch?.problem).toContain('could not be reached');
    expect(watchCompany(ctx, { id, register: false, page: '', visits: false }).watch).toBeNull();
  });

  it('watches GLEIF without a key, and needs to know the entry', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose Bakery' });
    expect(() => watchCompany(ctx, { id, register: true, visits: false })).toThrow(
      'Look the company up',
    );
    const net = fakeNet({
      [GLEIF]: { data: [leiRecord('Rose Bakery Ltd')] },
      [`${GLEIF}/${LEI}`]: { data: leiRecord('Rose Bakery Ltd') },
    });
    await lookUpCompany(ctx, { id, in: ['gleif'] }, net.deps);
    watchCompany(ctx, { id, register: true, visits: false });
    await checkWatchedCompanies(ctx, net.deps);
    net.pages[`${GLEIF}/${LEI}`] = { data: leiRecord('Rose Bakery Ltd', { status: 'INACTIVE' }) };
    ctx.advance(DAY);
    // Switched off while SAM was looking: nothing is written.
    const off = {
      ...net.deps,
      fetch: ((...args: Parameters<typeof fetch>) => {
        watchCompany(ctx, { id, register: false, page: '', visits: false });
        return net.deps.fetch(...args);
      }) as typeof fetch,
    };
    await checkWatchedCompanies(ctx, off);
    expect(companyWatch(ctx, id).signals).toEqual([]);
    ctx.db.prepare('DELETE FROM company_facts').run();
    ctx.db
      .prepare(
        "INSERT INTO company_watches (company_id, register, visits, visits_since, next_at) VALUES (?, 1, 0, '', '')",
      )
      .run(id);
    await checkWatchedCompanies(ctx, net.deps);
    expect(companyWatch(ctx, id).watch?.problem).toContain('no longer knows');
    // A merge keeps the watch.
    const twin = createCompany(ctx, { name: 'Rose' }).id;
    mergeCompanies(ctx, twin, id);
    expect(companyWatch(ctx, twin).watch).not.toBeNull();
  });

  it('says when people it knows from there visit your website', async () => {
    const ctx = makeCtx();
    const { id } = createCompany(ctx, { name: 'Rose Bakery' });
    const person = createContact(ctx, { firstName: 'Ann', companyId: id });
    linkVisitor(ctx, VISITOR, person.id);
    visit(ctx, '/old', 'v0');
    ctx.advance(1000);
    watchCompany(ctx, { id, register: false, visits: true });
    ctx.advance(1000);
    visit(ctx, '/prices', 'v1');
    visit(ctx, '/prices/big', 'v2');
    await checkWatchedCompanies(ctx);
    expect(companyWatch(ctx, id).signals.map((s) => s.says)).toEqual([
      'Someone you know from there looked at 2 pages of your website.',
    ]);
    ctx.advance(DAY);
    await checkWatchedCompanies(ctx);
    expect(companyWatch(ctx, id).signals).toHaveLength(1);
  });

  it('can start an automation, and compares only sentences', () => {
    const ctx = makeCtx();
    expect(MORE_EVENTS).toContain('company.signal');
    expect(pageLines('<p>Menu</p><p>We open at nine. We close at five.</p>')).toEqual([
      'We open at nine.',
      'We close at five.',
    ]);
    expect(listConnectables(ctx).find((c) => c.id === 'companies-house')?.on).toBe(false);
  });
});

describe('companies on your website', () => {
  it('counts only people who said who they are, and guesses nothing', () => {
    const ctx = makeCtx();
    expect(companiesOnWebsite(ctx)).toEqual({ companies: [], noCompany: 0, nameless: 0 });
    const { id } = createCompany(ctx, { name: 'Rose Bakery' });
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@rose.test', companyId: id });
    const bob = createContact(ctx, { email: 'bob@other.test' });
    const pat = createContact(ctx, { email: 'pat@web.de' });
    const people = [ann, bob, pat, null];
    people.forEach((p, i) => {
      const visitor = `${VISITOR}-${String(i)}`;
      if (p !== null) linkVisitor(ctx, visitor, p.id);
      visit(ctx, '/prices', `a${String(i)}`, visitor);
      ctx.advance(1000);
      visit(ctx, '/prices', `b${String(i)}`, visitor);
    });
    const did = (type: string, url?: string) =>
      recordEvent(ctx, {
        type,
        contactId: ann.id,
        source: 'system',
        properties: url === undefined ? {} : { url },
      });
    did('form.submitted');
    did('booking.created');
    did('email.clicked', 'https://mine.test/offer?utm=1');
    did('email.clicked', 'https://mine.test');
    did('email.clicked', 'https://mine.test.evil.test/x');
    did('email.clicked', 'https://news.test/story');
    const all = companiesOnWebsite(ctx, { days: 7 });
    expect(all.noCompany).toBe(2);
    expect(all.nameless).toBe(2);
    expect(all.companies.map((c) => [c.name, c.id, c.visits])).toEqual([
      ['Rose Bakery', id, 4],
      ['other.test', null, 2],
    ]);
    const [rose, other] = all.companies;
    expect(rose?.people).toEqual([
      {
        id: ann.id,
        name: 'Ann',
        via: 'sent a form, made a booking, opened a link in an email',
      },
    ]);
    expect(rose?.pages.find((p) => p.url === 'https://mine.test/prices')).toMatchObject({
      times: 2,
      title: 'Page /prices',
    });
    expect(JSON.stringify(all)).not.toContain('token');
    expect(other?.people[0]).toMatchObject({
      name: 'bob@other.test',
      via: 'told you who they are',
    });
    expect(companiesOnWebsite(ctx, { companyId: id }).companies).toHaveLength(1);
    updateContact(ctx, ann.id, { companyId: null });
    expect(companiesOnWebsite(ctx, { companyId: id }).companies).toEqual([]);
    ctx.advance(8 * DAY);
    expect(companiesOnWebsite(ctx, { days: 7 }).companies).toEqual([]);
  });
});
