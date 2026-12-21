import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal } from '../src/crm/deals.js';
import { exportCsv, type ExportKind } from '../src/crm/export.js';
import { createSegment } from '../src/crm/segments.js';
import { parseCsv } from '../src/util/csv.js';
import { makeCtx } from './helpers.js';

describe('exporting to a spreadsheet', () => {
  it('exports contacts, a list, companies and deals with their custom fields', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'flower',
      label: 'Favourite flower',
      type: 'text',
    });
    const co = createCompany(ctx, { name: 'Bloom, Ltd' });
    const ann = createContact(ctx, {
      email: 'ann@mail.example',
      firstName: 'Ann',
      lastName: '"Annie" Lee',
      companyId: co.id,
      lifecycleStage: 'customer',
      custom: { flower: '=HYPERLINK("x")' },
    });
    createContact(ctx, { email: 'bo@mail.example', firstName: 'Bo' });
    const gone = createContact(ctx, { email: 'gone@mail.example' });
    setContactArchived(ctx, gone.id, true);
    createDeal(ctx, { name: 'Wedding', contactId: ann.id, companyId: co.id, amount: 1250.5 });

    const all = exportCsv(ctx, 'contacts');
    expect(all.csv.startsWith('﻿')).toBe(true);
    expect(all.filename).toBe(`contacts-${ctx.now().toISOString().slice(0, 10)}.csv`);
    expect(all.rows).toBe(2);
    const rows = parseCsv(all.csv.slice(1));
    expect(rows[0]).toEqual([
      'Email',
      'First name',
      'Last name',
      'Phone',
      'Company',
      'Stage',
      'Source',
      'Owner',
      'Added',
      'Country',
      'Region',
      'Postcode',
      'Favourite flower',
    ]);
    expect(rows[1]?.slice(0, 6)).toEqual([
      'ann@mail.example',
      'Ann',
      '"Annie" Lee',
      '',
      'Bloom, Ltd',
      'customer',
    ]);
    expect(rows[1]?.[12]).toBe('\'=HYPERLINK("x")');

    const seg = createSegment(ctx, {
      name: 'Customers!',
      filter: { all: [{ field: 'lifecycleStage', op: 'eq', value: 'customer' }] },
    });
    const list = exportCsv(ctx, 'contacts', { segmentId: seg.id });
    expect(list.filename).toMatch(/^contacts-customers-\d{4}/);
    expect(list.rows).toBe(1);

    expect(parseCsv(exportCsv(ctx, 'companies').csv.slice(1))[1]?.[0]).toBe('Bloom, Ltd');
    const deals = parseCsv(exportCsv(ctx, 'deals').csv.slice(1));
    expect(deals[1]?.slice(0, 7)).toEqual([
      'Wedding',
      'Sales pipeline',
      'New',
      '1250.50',
      'USD',
      'Ann "Annie" Lee',
      'Bloom, Ltd',
    ]);

    expect(() => exportCsv(ctx, 'deals', { segmentId: seg.id })).toThrow('Only contacts');
    expect(() => exportCsv(ctx, 'tasks' as ExportKind)).toThrow("Can't export tasks");
  });
});
