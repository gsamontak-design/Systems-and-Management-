import { beforeEach, describe, expect, it } from 'vitest';
import { addEmailPicture } from '../src/channels/emailPictures.js';
import { subscribe, unsubscribe } from '../src/channels/consent.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { recordEvent } from '../src/events/events.js';
import { createForm, submitForm } from '../src/forms/forms.js';
import { contactTouches } from '../src/insights/attribution.js';
import {
  adHandover,
  adLength,
  deleteAdPlan,
  getAdPlan,
  listAdPlans,
  saveAdPlan,
  suggestAdTexts,
  type AdPlanInput,
} from '../src/marketing/ads.js';
import { checkAdCustomers, exportAdCustomers } from '../src/marketing/adCustomers.js';
import { setAdConsent } from '../src/marketing/adLists.js';
import { adResults, readAdReport, saveAdReport } from '../src/marketing/adReports.js';
import { getCampaign, listCampaigns } from '../src/marketing/campaigns.js';
import { setExchangeRate } from '../src/revenue/currency.js';
import { listAudit } from '../src/team/audit.js';
import { listNotifications } from '../src/team/notifications.js';
import { parseCsv } from '../src/util/csv.js';
import { fakeAi } from './batch6FrontDesk.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
  ctx.actor = { kind: 'user', id: 'u1', name: 'Sam' };
});

const PLAN: AdPlanInput = {
  service: 'google',
  name: 'Spring Boilers',
  goal: 'leads',
  pageUrl: 'https://shop.example/boilers?size=m&utm_source=old',
  area: 'Leeds\n\nYork, "old town"',
  keywords: ['boiler repair', ' boiler   repair ', 'new boiler'],
  currency: 'USD',
  daily: 10,
  startsOn: '2026-11-01',
  endsOn: '2026-12-31',
  headlines: ['-20% on repairs', 'Warm by tonight'],
  texts: ['We come today, and tell you the price first.'],
  warnAfter: 25,
};
const plan = (more: Partial<AdPlanInput> = {}) => saveAdPlan(ctx, null, { ...PLAN, ...more });
const file = (text: string) => Buffer.from(text).toString('base64');

describe('planning an ad campaign', () => {
  it('makes a campaign with its own tag and one tagged link', () => {
    const p = plan();
    expect(p).toMatchObject({
      tag: 'spring-boilers',
      dailyCents: 1000,
      warnCents: 2500,
      keywords: ['boiler repair', 'new boiler'],
      problems: [],
      link: 'https://shop.example/boilers?size=m&utm_source=google&utm_medium=paid&utm_campaign=spring-boilers',
    });
    expect(getCampaign(ctx, p.campaignId)).toMatchObject({ startsOn: '2026-11-01' });
    const again = saveAdPlan(ctx, p.id, { ...PLAN, name: 'Summer', endsOn: null, warnAfter: null });
    expect(again).toMatchObject({ name: 'Summer', tag: 'spring-boilers', endsOn: null });
    expect(listAdPlans(ctx)).toHaveLength(1);
    expect(() => saveAdPlan(ctx, p.id, { ...PLAN, service: 'meta' })).toThrow('another ad company');
    expect(() => plan({ name: 'Summer' })).toThrow('already a campaign');
    expect(() => plan({ name: 'x', pageUrl: 'nope' })).toThrow('is not a web address');
    expect(() => plan({ name: 'x', daily: 0 })).toThrow('more than nothing');
    expect(() => plan({ name: 'x', pictureId: 'pic_nothere' })).toThrow('was not found');
    expect(listCampaigns(ctx)).toHaveLength(1);
    deleteAdPlan(ctx, p.id);
    expect(listCampaigns(ctx)).toEqual([]);
    expect(() => getAdPlan(ctx, p.id)).toThrow('was not found');
    // A name no link can hold still gets a tag.
    expect(plan({ name: '春の' }).tag).toMatch(/^ad-[a-z0-9]{10}$/);
  });

  it('counts characters against the limits it knows, and says where it knows none', () => {
    expect(adLength('microsoft', '暖かいab')).toBe(8);
    expect(adLength('google', '暖かいab')).toBe(5);
    const long = 'x'.repeat(31);
    expect(plan({ headlines: [long], texts: ['y'.repeat(500)] }).problems).toEqual([
      `The headline “${long}” has 31 characters; Google Ads takes 30.`,
    ]);
    expect(plan({ name: 'm', service: 'microsoft' }).problems).toEqual([
      'Write at least 3 headlines for Microsoft Advertising.',
      'Write at least 2 texts for Microsoft Advertising.',
    ]);
    const many = Array.from({ length: 16 }, (_, i) => `h${String(i)}`);
    expect(plan({ name: 'g', headlines: many, texts: [] }).problems).toEqual([
      'Google Ads takes at most 15 headlines.',
      'Write at least 1 text for Google Ads.',
    ]);
    expect(plan({ name: 'f', service: 'meta', headlines: [long.repeat(5)] }).problems).toEqual([]);
  });

  it('writes a file for Google with everything paused and the words as typed', () => {
    const handover = adHandover(ctx, plan().id);
    expect(handover.file?.name).toBe('google-spring-boilers.csv');
    const [head = [], ...rows] = parseCsv(handover.file?.csv ?? '');
    const objects = rows.map((r) =>
      Object.fromEntries(
        head.map((h, i): [string, string] => [h, r[i] ?? '']).filter(([, v]) => v !== ''),
      ),
    );
    expect(objects).toEqual([
      {
        Campaign: 'Spring Boilers',
        'Campaign type': 'Search',
        Networks: 'Google Search',
        'Campaign status': 'Paused',
        'Campaign daily budget': '10.00',
        'Start date': '2026-11-01',
        'End date': '2026-12-31',
      },
      { Campaign: 'Spring Boilers', Location: 'Leeds' },
      { Campaign: 'Spring Boilers', Location: 'York, "old town"' },
      { Campaign: 'Spring Boilers', 'Ad group': 'Ads', 'Ad group status': 'Enabled' },
      ...['boiler repair', 'new boiler'].map((Keyword) => ({
        ...{ Campaign: 'Spring Boilers', 'Ad group': 'Ads', Keyword, 'Match type': 'Broad' },
      })),
      {
        ...{ Campaign: 'Spring Boilers', 'Ad group': 'Ads', Status: 'Enabled' },
        'Headline 1': '-20% on repairs',
        'Headline 2': 'Warm by tonight',
        'Description 1': 'We come today, and tell you the price first.',
        'Final URL': getAdPlan(ctx, listAdPlans(ctx)[0]?.id ?? '').link,
      },
    ]);
    expect(() => adHandover(ctx, plan({ name: 'k', keywords: [] }).id)).toThrow('search for');
    const ms = plan({
      ...{ name: 'ms', service: 'microsoft', endsOn: null },
      ...{ headlines: ['a', 'b', 'c'], texts: ['d', 'e'] },
    });
    expect(adHandover(ctx, ms.id).steps[0]?.text).toContain('Microsoft Advertising Editor');
  });

  it('gives steps with things to copy where no file is known', () => {
    const picture = addEmailPicture(ctx, { name: 'a.png', data: 'iVBORw0KGgo=' });
    const steps = adHandover(ctx, plan({ service: 'meta', pictureId: picture.id }).id);
    expect(steps.file).toBeNull();
    const copy = steps.steps.flatMap((s) => s.copy);
    expect(copy).toContainEqual({ label: 'Place', value: 'Leeds' });
    expect(copy.at(-1)?.value).toContain('utm_source=meta');
    expect(steps.steps.some((s) => s.text.includes('picture'))).toBe(true);
    const bare = adHandover(
      ctx,
      plan({ name: 'c', service: 'chatgpt', area: '', endsOn: null }).id,
    );
    expect(bare.steps.flatMap((s) => s.copy).map((c) => c.label)).not.toContain('Last day');
  });

  it('suggests words that fit, and warns of what the AI made up', async () => {
    const ask = { service: 'google' as const, goal: 'leads' as const, about: 'Boiler repair' };
    const { model, asked } = fakeAi(() => ({
      headlines: ['Boiler fixed today', 'x'.repeat(31)],
      texts: ['Only £5 this week'],
    }));
    const r = await suggestAdTexts(ctx, model, ask);
    expect(r).toMatchObject({ headlines: ['Boiler fixed today'], texts: ['Only £5 this week'] });
    expect(r.warning).toContain('Check this first');
    expect(asked[0]).toContain('<data>');
    await expect(suggestAdTexts(ctx, fakeAi(() => 'no').model, ask)).rejects.toThrow('could not');
    const long = { headlines: ['x'.repeat(40)], texts: [] };
    await expect(suggestAdTexts(ctx, fakeAi(() => long).model, ask)).rejects.toThrow('too long');
    const fine = await suggestAdTexts(
      ctx,
      fakeAi(() => ({ headlines: ['Warm home'], texts: [] })).model,
      { ...ask, service: 'meta' },
    );
    expect(fine.warning).toBeNull();
  });
});

const GOOGLE = `Campaign report
"November 1, 2026 - November 30, 2026"
Campaign status,Campaign,Currency code,Clicks,Cost
Paused,Spring Boilers,USD,"1,200","1,234.50"
Paused,Something else,USD,3,4.00
Total: Account,--,USD,"1,203","1,238.50"
`;

describe('reports of what ads cost', () => {
  it('reads a Google report with its dates above the table, once however often', () => {
    const p = plan();
    const seen = readAdReport(ctx, { service: 'google', data: file(GOOGLE) });
    expect(seen).toMatchObject({
      ...{ needs: [], from: '2026-11-01', until: '2026-11-30', unread: 0 },
      campaigns: [
        {
          name: 'Spring Boilers',
          planId: p.id,
          clicks: 1200,
          costs: [{ currency: 'USD', cents: 123450 }],
        },
        { name: 'Something else', planId: null, clicks: 3 },
      ],
    });
    for (let i = 0; i < 2; i += 1) {
      expect(saveAdReport(ctx, { service: 'google', data: file(GOOGLE) })).toEqual({
        ...{ campaigns: 1, from: '2026-11-01', until: '2026-11-30' },
      });
    }
    const results = adResults(ctx, p.id);
    expect(results).toMatchObject({
      ...{ costCents: 123450, clicks: 1200, leads: 0, customers: 0, costPerLeadCents: null },
      returnPercent: -100,
    });
    expect(results.warnings.map((w) => w.text)).toEqual([
      '$1,234.50 spent in 30 days. The plan was at most $300.00.',
      '$1,234.50 spent and nobody has got in touch yet.',
    ]);
    expect(getCampaign(ctx, p.campaignId).costCents).toBe(123450);
    // Told once each, not again with every report.
    const told = listNotifications(ctx, 'u1').items.filter((n) => n.type === 'ads.warning');
    expect(told).toHaveLength(2);
    expect(told[1]?.text).toContain('Ads “Spring Boilers”: $1,234.50 spent in 30 days');
  });

  it('asks what the file does not say, and remembers the match', () => {
    const p = plan({ service: 'linkedin', currency: 'EUR' });
    const data = file(
      'When;Kampagne;Kosten;Klicks\n03.11.2026;Heizung;1.234;5\n04.11.2026;Heizung;2.000;1\n05.11.2026;Heizung;?;1\n',
    );
    const ask = { service: 'linkedin' as const, data };
    expect(readAdReport(ctx, ask)).toMatchObject({
      headings: ['When', 'Kampagne', 'Kosten', 'Klicks'],
      needs: ['campaign', 'cost'],
    });
    const columns = { campaign: 1, cost: 2, clicks: 3, day: 0 };
    expect(readAdReport(ctx, { ...ask, columns }).needs).toEqual(['order', 'decimal', 'currency']);
    expect(() => saveAdReport(ctx, { ...ask, columns })).toThrow('questions');
    const told = { ...ask, columns, decimal: ',', currency: 'EUR' } as const;
    const answered = { ...told, order: 'dmy' } as const;
    const seen = readAdReport(ctx, answered);
    expect(seen).toMatchObject({
      ...{ needs: [], unread: 1, from: '2026-11-03', until: '2026-11-04' },
      campaigns: [{ name: 'Heizung', planId: null, costs: [{ currency: 'EUR', cents: 323400 }] }],
    });
    expect(() => saveAdReport(ctx, answered)).toThrow('which of your campaigns');
    saveAdReport(ctx, { ...answered, match: { Heizung: p.id } });
    expect(readAdReport(ctx, answered).campaigns[0]?.planId).toBe(p.id);
    expect(readAdReport(ctx, { ...answered, match: { Heizung: '' } }).campaigns[0]?.planId).toBe(
      null,
    );
    // Without a rate for the euro, the campaign keeps the cost it had.
    expect(getCampaign(ctx, p.campaignId).costCents).toBe(0);
  });

  it('reads files in UTF-16, from and until columns, and dates in words', () => {
    const p = plan({ service: 'meta' });
    const text =
      'Campaign name\tReporting starts\tReporting ends\tAmount spent (USD)\tLink clicks\nSpring Boilers\t2026-11-01\t2026-11-07\t12.3456\t4\n\t2026-11-01\t2026-11-07\t12.35\t4\n';
    const little = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const big = Buffer.from(little).swap16();
    for (const bytes of [little, big]) {
      saveAdReport(ctx, { service: 'meta', data: bytes.toString('base64') });
    }
    expect(adResults(ctx, p.id)).toMatchObject({ costCents: 1235, clicks: 4, until: '2026-11-07' });
    const daily = file(
      'Date,Campaign,Spend,Currency\n"Nov 6, 2026",Spring Boilers,1.50,USD\n7 November 2026,Spring Boilers,--,USD\n',
    );
    expect(() => saveAdReport(ctx, { service: 'meta', data: daily })).toThrow(
      'already has one sum for 1 Nov 2026 to 7 Nov 2026',
    );
    expect(adResults(ctx, p.id).costCents).toBe(1235);
    // Days without a date in the file: the person types them.
    const bare = file('Campaign,Spend\nSpring Boilers,2.00\n');
    const ask = { service: 'meta' as const, data: bare, currency: 'USD' };
    expect(readAdReport(ctx, ask).needs).toEqual(['dates']);
    saveAdReport(ctx, { ...ask, from: '2026-11-01', until: '2026-11-30' });
    expect(adResults(ctx, p.id)).toMatchObject({ costCents: 200, from: '2026-11-01' });
    expect(readAdReport(ctx, { ...ask, from: '2026-11-09', until: '2026-11-01' }).unread).toBe(1);
  });

  it('says so when the file is not a report', () => {
    const read = (data: string) => () => readAdReport(ctx, { service: 'google', data });
    expect(read(Buffer.from('PK\0\0').toString('base64'))).toThrow('not a CSV file');
    expect(read(file('hello'))).toThrow('no table');
    expect(read('%%')).toThrow('is not a file');
    const swapped = file('Day,Campaign,Cost\n12/05/2026,A,1.00\n');
    const ask = { service: 'google', data: swapped, currency: 'USD', order: 'mdy' } as const;
    expect(() => readAdReport(ctx, ask)).toThrow('still to come');
    // Dates and amounts that settle themselves.
    const seen = (day: string, cost: string) =>
      readAdReport(ctx, {
        ...{ service: 'google', currency: 'USD' },
        data: file(`Day,Campaign,Cost\n${day},A,"${cost}"\n`),
      });
    expect(seen('11/20/2026', '1,234,567')).toMatchObject({ order: 'mdy', decimal: '.' });
    expect(seen('20/11/2026', '0,123')).toMatchObject({ order: 'dmy', decimal: ',' });
    expect(seen('2026-11-20', '5')).toMatchObject({ order: 'dmy', decimal: '.' });
  });
});

describe('what the ads brought', () => {
  beforeEach(() => {
    createForm(ctx, {
      ...{ id: 'join', name: 'Join' },
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
    });
  });
  let n = 0;
  const lead = (email: string, more: Record<string, string> = {}) => {
    n += 1;
    const e = submitForm(
      ctx,
      'join',
      { email, _utm_source: 'google', _utm_campaign: 'spring-boilers', ...more },
      { key: `k${String(n)}` },
    );
    ctx.advance(60_000);
    return e.contactId ?? '';
  };
  const win = (contactId: string, amount: number, currency = 'USD') => {
    const stage = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won')?.id ?? '';
    return createDeal(ctx, { name: 'Boiler', contactId, amount, currency, stageId: stage });
  };

  it('counts people, customers and money once, in the currency of the plan', () => {
    const p = plan();
    saveAdReport(ctx, { service: 'google', data: file(GOOGLE) });
    const a = lead('a@mail.example');
    lead('a@mail.example');
    const b = lead('b@mail.example');
    lead('c@mail.example');
    win(a, 2000);
    win(b, 100, 'EUR');
    expect(adResults(ctx, p.id)).toMatchObject({
      ...{ leads: 3, customers: 2, wonCents: 200000, costPerLeadCents: 41150 },
      ...{ returnPercent: 62, leftOut: ['EUR'] },
    });
    setExchangeRate(ctx, { currency: 'EUR', rate: 0.5 });
    expect(adResults(ctx, p.id)).toMatchObject({ wonCents: 220000, leftOut: [] });
  });

  it('keeps lead forms as a touch of their campaign', () => {
    const { id } = createContact(ctx, { email: 'l@mail.example' });
    const properties = { form: 'Quote', utm: { source: 'meta', campaign: 'spring' } };
    recordEvent(ctx, { type: 'lead.received', contactId: id, properties });
    recordEvent(ctx, { type: 'lead.received', contactId: id, properties: { form: 'Quote' } });
    expect(contactTouches(ctx, id)).toMatchObject([
      { source: 'meta', campaign: 'spring' },
      { source: 'lead form', campaign: 'Quote' },
    ]);
  });

  it('tells Google only about clicks of people who agreed to that', () => {
    const click = (x: string) => ({ _gclid: `Cj0KCQ-${x}-AbCdEf` });
    const agree = (id: string) => {
      subscribe(ctx, id, { channel: 'email', basis: 'consent', source: 'test' });
      setAdConsent(ctx, id, { agreed: true, words: 'Ads are fine', source: 'test' });
      return id;
    };
    const yes = agree(lead('yes@mail.example', click('one')));
    lead('yes@mail.example', { _gclid: 'not a click id' });
    agree(lead('waiting@mail.example', click('two')));
    win(lead('silent@mail.example', click('three')), 10);
    const left = agree(lead('left@mail.example', click('four')));
    win(left, 20);
    unsubscribe(ctx, left, 'email', 'link');
    expect(() => exportAdCustomers(ctx, 'New customer')).toThrow('Nobody may be');
    win(yes, 250);
    ctx.advance(60_000);
    // A later win and a later click change nothing: the first win counts, for the click before it.
    win(yes, 999);
    lead('yes@mail.example', click('five'));
    const check = {
      customers: 1,
      leftOut: [
        { why: 'have not agreed to marketing email', people: 1 },
        { why: 'said no, or unsubscribed', people: 1 },
      ],
    };
    expect(checkAdCustomers(ctx)).toEqual(check);
    expect(() => exportAdCustomers(ctx, ' ')).toThrow('type the name');
    const made = exportAdCustomers(ctx, 'New customer');
    expect(made.csv).toBe(
      'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency\r\n' +
        'Cj0KCQ-one-AbCdEf,New customer,2026-12-03 00:05:00+0000,250.00,USD\r\n',
    );
    expect(made.csv).not.toContain('mail.example');
    expect(listAudit(ctx, {}).items[0]).toMatchObject({
      ...{ action: 'ad_customers.exported', actorName: 'Sam' },
      summary: 'Made a file for Google Ads with 1 click that became customers',
    });
  });
});

it('goes back to the schema before it, and forward again', () => {
  const schema = () =>
    ctx.db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
  const after = schema();
  migrateDown(ctx.db, migrations, 87);
  const before = schema();
  expect(JSON.stringify(before)).not.toMatch(/ad_plans|contract_prices|export_seen/);
  migrateUp(ctx.db, migrations);
  expect(schema()).toEqual(after);
});
