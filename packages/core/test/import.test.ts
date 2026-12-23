import { describe, expect, it } from 'vitest';
import {
  createCompany,
  findCompanyByDomain,
  getCompany,
  listCompanies,
} from '../src/crm/companies.js';
import { createContact, findContactByEmail, listContacts } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { listDeals } from '../src/crm/deals.js';
import {
  importCompanies,
  importContacts,
  importCustomFields,
  importDeals,
  suggestMapping,
} from '../src/crm/import.js';
import { createPipeline } from '../src/crm/pipelines.js';
import { saveSettings } from '../src/settings/settings.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

describe('suggestMapping', () => {
  it('maps common header spellings and custom fields, ignoring the rest', () => {
    expect(
      suggestMapping(
        [
          'E-mail Address',
          'First Name',
          'Surname',
          'Mobile',
          'Organisation',
          'Website',
          'Lead Source',
          'Plan Tier',
          'Notes',
          'Email',
        ],
        ['plan_tier'],
      ),
    ).toEqual({
      'E-mail Address': 'email',
      'First Name': 'firstName',
      Surname: 'lastName',
      Mobile: 'phone',
      Organisation: 'company',
      Website: 'companyDomain',
      'Lead Source': 'source',
      'Plan Tier': 'custom.plan_tier',
      Notes: 'ignore',
      Email: 'ignore',
    });
  });
});

describe('importContacts', () => {
  it('creates contacts and companies from a typical export', () => {
    const ctx = makeCtx();
    const csv = [
      'Email,Name,Phone,Company,Website,Lifecycle Stage',
      'jane@acme.io,Jane Van Doe,+1 415 555 0100,Acme,acme.io,MQL',
      'john@acme.io,John,,Acme,https://www.acme.io,customer',
      'ann@beta.co,Ann Lee,,Beta Ltd,,Sales Qualified',
      'bob@beta.co,Bob,,beta ltd,,',
    ].join('\n');
    const report = importContacts(ctx, csv);
    expect(report).toEqual({
      rows: 4,
      created: 4,
      updated: 0,
      skipped: 0,
      failed: 0,
      companiesCreated: 2,
      dryRun: false,
      errors: [],
    });
    const jane = findContactByEmail(ctx, 'jane@acme.io');
    expect(jane).toMatchObject({
      firstName: 'Jane',
      lastName: 'Van Doe',
      phone: '+14155550100',
      lifecycleStage: 'marketing_qualified',
      source: 'csv import',
      companyId: findCompanyByDomain(ctx, 'acme.io')?.id,
    });
    expect(findContactByEmail(ctx, 'ann@beta.co')?.lifecycleStage).toBe('sales_qualified');
    expect(findContactByEmail(ctx, 'bob@beta.co')?.companyId).toBe(
      findContactByEmail(ctx, 'ann@beta.co')?.companyId,
    );
    expect(listCompanies(ctx).items.map((c) => c.name)).toEqual(['Acme', 'Beta Ltd']);
  });

  it('upserts by email without blanking existing values', () => {
    const ctx = makeCtx();
    importContacts(ctx, 'email,first name,phone\njane@acme.io,Jane,4155550100');
    const report = importContacts(ctx, 'email,last name,phone\nJANE@acme.io,Doe,');
    expect(report).toMatchObject({ created: 0, updated: 1 });
    expect(findContactByEmail(ctx, 'jane@acme.io')).toMatchObject({
      firstName: 'Jane',
      lastName: 'Doe',
      phone: '4155550100',
    });
  });

  it('skips existing emails in create mode', () => {
    const ctx = makeCtx();
    importContacts(ctx, 'email\na@b.co');
    expect(importContacts(ctx, 'email,first name\na@b.co,New', { mode: 'create' })).toMatchObject({
      skipped: 1,
      created: 0,
    });
    expect(findContactByEmail(ctx, 'a@b.co')?.firstName).toBeNull();
  });

  it('reports bad rows by line and keeps importing the good ones', () => {
    const ctx = makeCtx();
    const csv =
      'email,phone,stage\nok@b.co,,\nbad-email,,\n,12,\nx@b.co,,unicorn\n,,\nlast@b.co,,lead\n';
    const report = importContacts(ctx, csv, {
      mapping: { email: 'email', phone: 'phone', stage: 'lifecycleStage' },
    });
    expect(report).toMatchObject({ rows: 6, created: 2, failed: 3, skipped: 1 });
    expect(report.errors.map((e) => e.line)).toEqual([3, 4, 5]);
    expect(report.errors[2]?.message).toContain('unicorn');
    expect(listContacts(ctx).items.map((c) => c.email)).toEqual(['ok@b.co', 'last@b.co']);
  });

  it('coerces custom field values from text', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'seats', label: 'Seats', type: 'number' });
    defineCustomField(ctx, { objectType: 'contact', key: 'vip', label: 'VIP', type: 'boolean' });
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'plan',
      label: 'Plan',
      type: 'select',
      options: ['Free', 'Pro'],
    });
    defineCustomField(ctx, { objectType: 'contact', key: 'renews', label: 'Renews', type: 'date' });
    defineCustomField(ctx, { objectType: 'contact', key: 'notes', label: 'Notes', type: 'text' });
    const csv =
      'email,seats,vip,plan,renews,notes\na@b.co,"1,200",Yes,pro,2027-01-01,hello\nb@b.co,,no,,,\nc@b.co,lots,,,,\nd@b.co,,maybe,,,\n';
    const report = importContacts(ctx, csv);
    expect(report).toMatchObject({ created: 2, failed: 2 });
    expect(findContactByEmail(ctx, 'a@b.co')?.custom).toEqual({
      seats: 1200,
      vip: true,
      plan: 'Pro',
      renews: '2027-01-01',
      notes: 'hello',
    });
    expect(findContactByEmail(ctx, 'b@b.co')?.custom).toEqual({ vip: false });
  });

  it('uses a custom source and an explicit mapping with ignored columns', () => {
    const ctx = makeCtx();
    const report = importContacts(ctx, 'col1,col2\na@b.co,secret', {
      mapping: { col1: 'email', col2: 'ignore' },
      source: 'trade show',
    });
    expect(report.created).toBe(1);
    expect(findContactByEmail(ctx, 'a@b.co')?.source).toBe('trade show');
  });

  it('does nothing in a dry run but reports what would happen', () => {
    const ctx = makeCtx();
    const report = importContacts(ctx, 'email,company\na@b.co,Acme\nnope,', { dryRun: true });
    expect(report).toMatchObject({ dryRun: true, created: 1, failed: 1, companiesCreated: 1 });
    expect(listContacts(ctx).items).toEqual([]);
    expect(listCompanies(ctx).items).toEqual([]);
  });

  it('handles a file with only a header', () => {
    const ctx = makeCtx();
    expect(importContacts(ctx, 'email\n')).toMatchObject({ rows: 0, created: 0 });
  });

  it.each([
    ['no identifying column', 'notes\nx', undefined],
    ['an empty file', '', undefined],
    ['a mapping to a missing column', 'email\na@b.co', { nope: 'email' }],
    ['a mapping to an unknown field', 'email\na@b.co', { email: 'favouriteColour' }],
    [
      'a mapping to an unknown custom field',
      'email,x\na@b.co,1',
      { email: 'email', x: 'custom.nope' },
    ],
    ['two columns to one field', 'a,b\nx@y.co,z@y.co', { a: 'email', b: 'email' }],
  ])('rejects %s', (_label, csv, mapping) => {
    const ctx = makeCtx();
    expect(() => importContacts(ctx, csv, mapping === undefined ? {} : { mapping })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('rejects unknown options', () => {
    const ctx = makeCtx();
    expect(() => importContacts(ctx, 'email\na@b.co', { mode: 'merge' } as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('imports 10k rows in under 5 seconds', () => {
    const ctx = makeCtx();
    const lines = ['email,first name,company'];
    for (let i = 0; i < 10_000; i++)
      lines.push(`user${i}@corp${i % 50}.com,User ${i},Corp ${i % 50}`);
    // Time SAM itself works, not time spent waiting while other checks use the computer.
    const start = process.cpuUsage();
    const report = importContacts(ctx, lines.join('\n'));
    const { user, system } = process.cpuUsage(start);
    expect(report).toMatchObject({ created: 10_000, failed: 0, companiesCreated: 50 });
    // Shared GitHub runners are about 30% slower than a client's Mac; the 5 s bar is for real machines.
    expect((user + system) / 1000).toBeLessThan(process.env.CI === 'true' ? 10_000 : 5000);
  }, 60_000);
});

describe('importCompanies', () => {
  it('suggests columns for companies', () => {
    expect(
      suggestMapping(
        ['Company Name', 'Website', 'Sector', 'Head office', 'Owner', 'Notes'],
        [],
        'companies',
      ),
    ).toEqual({
      'Company Name': 'name',
      Website: 'domain',
      Sector: 'industry',
      'Head office': 'parent',
      Owner: 'owner',
      Notes: 'ignore',
    });
  });

  it('creates companies with custom fields, owners and parents, and updates instead of duplicating', () => {
    const ctx = makeCtx();
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    defineCustomField(ctx, { objectType: 'company', key: 'staff', label: 'Staff', type: 'number' });
    expect(importCustomFields(ctx, 'companies')).toEqual(['staff']);
    const old = createCompany(ctx, { name: 'Acme', domain: 'acme.example', industry: 'Tools' });
    const csv = [
      'Name,Website,Industry,Parent,Owner,Staff',
      'Acme Ltd,https://www.acme.example,,,,"1,200"',
      'Bloom Group,bloom.example,Flowers,,sam@bloom.example,12',
      'Bloom North,,Flowers,bloom.example,,',
      ',,,,,',
      'Ghost,,,No Such Co,,',
      'Nobody,,,,Pat,',
    ].join('\n');
    const report = importCompanies(ctx, csv);
    expect(report).toMatchObject({ rows: 6, created: 2, updated: 1, skipped: 1, failed: 2 });
    expect(report.errors).toEqual([
      { line: 6, message: 'no company called "No Such Co"' },
      { line: 7, message: 'no one on the team called "Pat"' },
    ]);
    expect(getCompany(ctx, old.id)).toMatchObject({ name: 'Acme Ltd', industry: 'Tools' });
    const bloom = findCompanyByDomain(ctx, 'bloom.example');
    expect(bloom).toMatchObject({ ownerId: sam.id, industry: 'Flowers', custom: { staff: 12 } });
    const north = listCompanies(ctx, { search: 'North' }).items[0];
    expect(north?.parentId).toBe(bloom?.id);
    // A second run matches by name too, so nothing is duplicated.
    const again = importCompanies(ctx, 'Name\nbloom north\nAcme Ltd');
    expect(again).toMatchObject({ created: 0, updated: 2 });
    expect(importCompanies(ctx, 'name\nAcme Ltd', { mode: 'create' })).toMatchObject({
      skipped: 1,
    });
    expect(listCompanies(ctx).items).toHaveLength(3);
  });

  it('uses the website as the name when there is no name, and reports bad websites', () => {
    const ctx = makeCtx();
    const report = importCompanies(ctx, 'website\nshop.example\nnot a site');
    expect(report).toMatchObject({ created: 1, failed: 1 });
    expect(findCompanyByDomain(ctx, 'shop.example')?.name).toBe('shop.example');
    expect(importCompanies(ctx, 'name,domain\n,', { dryRun: true })).toMatchObject({ skipped: 1 });
  });

  it('saves nothing in a dry run and rejects a file without a name or website column', () => {
    const ctx = makeCtx();
    expect(importCompanies(ctx, 'name\nAcme', { dryRun: true })).toMatchObject({
      created: 1,
      dryRun: true,
    });
    expect(listCompanies(ctx).items).toEqual([]);
    expect(() => importCompanies(ctx, 'industry\nTools')).toThrow(
      expect.objectContaining({
        code: 'VALIDATION',
        message: 'Map a column to the company name or website',
      }),
    );
    expect(() => importCompanies(ctx, 'name\nAcme', { mapping: { name: 'email' } })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});

describe('importDeals', () => {
  const setup = () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@lee.example', firstName: 'Ann' });
    const lee = createCompany(ctx, { name: 'Lee Studio', domain: 'lee.example' });
    const sales = createPipeline(ctx, {
      name: 'Sales',
      stages: [
        { name: 'New' },
        { name: 'Proposal' },
        { name: 'Won', outcome: 'won' },
        { name: 'Lost', outcome: 'lost' },
      ],
    });
    createPipeline(ctx, {
      name: 'Renewals',
      stages: [
        { name: 'New' },
        { name: 'Done', outcome: 'won' },
        { name: 'Gone', outcome: 'lost' },
      ],
    });
    return { ctx, ann, lee, sales };
  };

  it('suggests columns for deals', () => {
    expect(
      suggestMapping(
        [
          'Deal Name',
          'Value',
          'Currency',
          'Pipeline',
          'Deal Stage',
          'Close Date',
          'Contact Email',
          'Company',
        ],
        [],
        'deals',
      ),
    ).toEqual({
      'Deal Name': 'name',
      Value: 'amount',
      Currency: 'currency',
      Pipeline: 'pipeline',
      'Deal Stage': 'stage',
      'Close Date': 'closeDate',
      'Contact Email': 'contactEmail',
      Company: 'company',
    });
  });

  it('creates deals in the named pipeline and stage, linked to contacts and companies', () => {
    const { ctx, ann, lee, sales } = setup();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      defaultCurrency: 'EUR',
    });
    defineCustomField(ctx, { objectType: 'deal', key: 'source', label: 'Source', type: 'text' });
    const csv = [
      'Deal,Amount,Currency,Pipeline,Stage,Close date,Email,Company,Source',
      'Big order,"$1,250.50",,sales,proposal,2027-01-31,ANN@lee.example,lee.example,fair',
      'Small order,90,usd,,Won,,,Lee Studio,',
      'Plain,,,,,,,,',
    ].join('\n');
    const report = importDeals(ctx, csv);
    expect(report).toMatchObject({ created: 3, failed: 0, errors: [] });
    const deals = listDeals(ctx).items;
    const big = deals.find((d) => d.name === 'Big order');
    const proposal = sales.stages.find((st) => st.name === 'Proposal');
    expect(big).toMatchObject({
      amountCents: 125_050,
      currency: 'EUR',
      stageId: proposal?.id,
      closeDate: '2027-01-31',
      contactId: ann.id,
      companyId: lee.id,
      custom: { source: 'fair' },
    });
    expect(deals.find((d) => d.name === 'Small order')).toMatchObject({
      currency: 'USD',
      amountCents: 9000,
      companyId: lee.id,
      stageId: sales.stages.find((st) => st.name === 'Won')?.id,
    });
    expect(deals.find((d) => d.name === 'Plain')?.amountCents).toBeNull();
  });

  it('reports unknown pipelines, stages, contacts and companies instead of guessing', () => {
    const { ctx } = setup();
    const csv = [
      'name,pipeline,stage,contact email,company,amount,close date,owner',
      'A,Nope,,,,,,',
      'B,Sales,Nope,,,,,',
      'C,,Nope,,,,,',
      'D,,New,,,,,',
      'E,,,zed@zed.example,,,,',
      'F,,,,Nowhere,,,',
      'G,,,,,lots,,',
      'H,,,,,,31/01/2027,',
      'I,,,,,,,Pat',
      ',Sales,,,,,,',
      'J,Renewals,New,,,,,',
    ].join('\n');
    const report = importDeals(ctx, csv);
    expect(report).toMatchObject({ created: 1, failed: 10 });
    expect(report.errors.map((e) => e.message)).toEqual([
      'no pipeline called "Nope"',
      'no stage called "Nope" in the "Sales" pipeline',
      'no stage called "Nope"',
      'more than one pipeline has a stage called "New": add a Pipeline column',
      'no contact with email "zed@zed.example"',
      'no company called "Nowhere"',
      '"lots" is not an amount',
      '"31/01/2027" is not a date like 2026-03-31',
      'no one on the team called "Pat"',
      'a deal needs a name',
    ]);
  });

  it('places a deal by stage alone on a fresh workspace, and dry runs save nothing', () => {
    const ctx = makeCtx();
    expect(importDeals(ctx, 'name,stage\nFirst,nope')).toMatchObject({ failed: 1 });
    expect(importDeals(ctx, 'name,amount\nX,5', { dryRun: true })).toMatchObject({ created: 1 });
    expect(listDeals(ctx).items).toEqual([]);
    expect(() => importDeals(ctx, 'amount\n5')).toThrow(
      expect.objectContaining({ message: 'Map a column to the deal name' }),
    );
  });
});
