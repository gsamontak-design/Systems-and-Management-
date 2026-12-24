import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  dataExportDue,
  dataExportStatus,
  exportDataNow,
  saveDataExport,
  type DataExportInput,
} from '../src/config/dataExport.js';
import { initWorkspace, type Workspace } from '../src/config/workspace.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact, updateContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal } from '../src/crm/deals.js';
import { createTask } from '../src/crm/activities.js';
import { createInvoice, issueInvoice, recordPayment } from '../src/revenue/invoices.js';
import { createProduct } from '../src/revenue/products.js';
import { createTicket } from '../src/service/tickets.js';
import { listAudit } from '../src/team/audit.js';
import { parseCsv } from '../src/util/csv.js';
import { makeCtx, tempDir, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;
let ctx: TestCtx;
let workspace: Workspace;
/** Its name ends with a space, like some drives. */
let folder: string;
beforeEach(() => {
  ctx = makeCtx();
  workspace = initWorkspace(join(tempDir('export'), 'sam'), { name: 'Fern' });
  folder = tempDir('warehouse');
});
const SETTINGS = { kinds: ['contacts'], mode: 'whole', every: 'day' } as const;
const save = (more: Partial<DataExportInput> = {}) =>
  saveDataExport(ctx, workspace, { ...SETTINGS, kinds: ['contacts'], folder, ...more });
const run = () => exportDataNow(ctx, workspace);
const inside = (...path: string[]) => join(folder, 'SAM data', ...path);
const table = (...path: string[]) => {
  const [head = [], ...rows] = parseCsv(readFileSync(inside(...path), 'utf8'));
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
};

describe('data for a warehouse', () => {
  it('is off until someone turns it on, and can be turned off', async () => {
    expect(dataExportStatus(ctx).settings).toBeNull();
    expect(dataExportDue(ctx)).toBe(false);
    await expect(run()).rejects.toThrow('The export is off');
    const { settings } = await save();
    expect(settings).toMatchObject({
      ...{ schedule: 'every day at 06:00', nextAt: '2026-12-03T06:00:00.000Z' },
      ...{ lastGoodAt: null, into: inside() },
    });
    expect(existsSync(inside())).toBe(false);
    expect((await saveDataExport(ctx, workspace, null)).settings).toBeNull();
    expect(listAudit(ctx, {}).items.map((a) => a.action)).toEqual([
      ...['data_export.off', 'data_export.on'],
    ]);
  });

  it('writes every kind whole, with a plain description of the columns', async () => {
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'shoe',
      label: 'Shoe size',
      type: 'number',
    });
    const firm = createCompany(ctx, { name: '=HYPERLINK("x")' });
    const ann = createContact(ctx, {
      ...{ firstName: 'Ann, "A"', email: 'ann@mail.example', phone: '+442079460001' },
      ...{ companyId: firm.id, custom: { shoe: -3 } },
    });
    const deal = createDeal(ctx, { name: 'Roof', amount: 12.5, contactId: ann.id });
    createTask(ctx, { title: 'Call', contactId: ann.id });
    createTicket(ctx, { subject: 'Leak', contactId: ann.id });
    createProduct(ctx, { name: 'Tile', unitPrice: 2 });
    const invoice = issueInvoice(
      ctx,
      createInvoice(ctx, {
        ...{ contactId: ann.id, dealId: deal.id },
        lines: [{ name: 'Tile', quantity: 2, unitPrice: 2 }],
      }).id,
    );
    recordPayment(ctx, invoice.id, { amount: 4, method: 'cash' });
    const kinds = dataExportStatus(ctx).kinds.map((k) => k.key);
    await save({ kinds });
    const { settings } = await run();
    expect(settings?.lastWrote).toBe(
      'Contacts: 1, Companies: 1, Deals: 1, Tasks: 1, Support tickets: 1, Invoices: 1, Payments: 1, Products: 1',
    );
    expect(readdirSync(inside()).sort()).toEqual(
      ['about-these-files.txt', ...kinds.map((k) => `${k}.csv`)].sort(),
    );
    expect(table('contacts.csv')).toMatchObject([
      {
        ...{ id: ann.id, first_name: 'Ann, "A"', phone: '+442079460001', custom_shoe: '-3' },
        ...{ company_id: firm.id, archived_at: '', labels: '[]' },
      },
    ]);
    expect(table('companies.csv')[0]?.name).toBe(`'=HYPERLINK("x")`);
    expect(table('deals.csv')).toMatchObject([
      { amount: '12.50', currency: 'USD', outcome: 'open', contact_id: ann.id },
    ]);
    expect(table('payments.csv')).toMatchObject([
      { invoice_id: invoice.id, amount: '4.00', refunded: '0.00', method: 'cash' },
    ]);
    expect(table('invoices.csv')).toMatchObject([{ status: 'paid', total: '4.00' }]);
    const about = readFileSync(inside('about-these-files.txt'), 'utf8');
    expect(about).toContain('custom_shoe: Your own field “Shoe size”');
    expect(about).toContain('not encrypted');
  });

  it('writes only what changed, with what is gone', async () => {
    const [a, b] = ['a', 'b'].map((n) => createContact(ctx, { email: `${n}@mail.example` }));
    await save({ mode: 'changes' });
    await run();
    ctx.advance(HOUR);
    expect((await run()).settings?.lastWrote).toBe('nothing had changed');
    updateContact(ctx, a?.id ?? '', { firstName: 'Ann' });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(b?.id);
    ctx.advance(HOUR);
    expect((await run()).settings?.lastWrote).toBe('Contacts: 1, Deleted: 1');
    expect(readdirSync(inside()).sort()).toEqual([
      ...['2026-12-03T00-00-00Z', '2026-12-03T02-00-00Z', 'about-these-files.txt'],
    ]);
    expect(table('2026-12-03T00-00-00Z', 'contacts.csv')).toHaveLength(2);
    expect(table('2026-12-03T02-00-00Z', 'contacts.csv')).toMatchObject([{ first_name: 'Ann' }]);
    expect(table('2026-12-03T02-00-00Z', 'deleted.csv')).toEqual([{ kind: 'contacts', id: b?.id }]);
    // A kind added later starts with all of it; the others go on.
    createCompany(ctx, { name: 'Oak' });
    await save({ mode: 'changes', kinds: ['companies', 'contacts'] });
    ctx.advance(HOUR);
    expect((await run()).settings?.lastWrote).toBe('Companies: 1');
    // Another folder starts with everything.
    folder = tempDir('other');
    await save({ mode: 'changes', kinds: ['contacts'] });
    expect((await run()).settings?.lastWrote).toBe('Contacts: 1');
  });

  it('says what is wrong with a folder, and tries again after a problem', async () => {
    await expect(save({ folder: 'here' })).rejects.toThrow('whole address');
    await expect(save({ folder: join(folder, 'none') })).rejects.toThrow('plugged in');
    await expect(save({ folder: workspace.root })).rejects.toThrow('outside');
    await expect(save({ kinds: [] })).rejects.toThrow('at least one kind');
    const locked = join(folder, 'locked');
    mkdirSync(locked, { mode: 0o500 });
    await expect(save({ folder: locked })).rejects.toThrow('not allowed');
    chmodSync(locked, 0o700);
    await save({ every: 'week', at: '09:00' });
    // Monday the 7th at nine.
    expect(dataExportStatus(ctx).settings?.nextAt).toBe('2026-12-07T09:00:00.000Z');
    writeFileSync(inside(), 'in the way');
    await expect(run()).rejects.toThrow('could not write the files');
    expect(dataExportStatus(ctx).settings).toMatchObject({ lastGoodAt: null });
    expect(dataExportStatus(ctx).settings?.lastError).toContain('could not write');
    expect(dataExportDue(ctx)).toBe(false);
    ctx.advance(HOUR);
    expect(dataExportDue(ctx)).toBe(true);
  });

  it('writes once at a time, and forgets a run that was turned off meanwhile', async () => {
    createContact(ctx, { email: 'a@mail.example' });
    await save({ mode: 'changes' });
    const first = run();
    await expect(run()).rejects.toThrow('right now');
    await saveDataExport(ctx, workspace, null);
    expect((await first).settings).toBeNull();
    expect(ctx.db.prepare('SELECT count(*) FROM export_seen').pluck().get()).toBe(0);
  });
});
