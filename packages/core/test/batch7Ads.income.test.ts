import { beforeEach, describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import {
  incomeBehind,
  incomeReport,
  incomeReportFile,
  type IncomeOptions,
} from '../src/insights/incomeReport.js';
import { setExchangeRate } from '../src/revenue/currency.js';
import { voidInvoice } from '../src/revenue/invoices.js';
import {
  billRecurringInvoices,
  cancelRecurringInvoice,
  createRecurringInvoice,
  pauseRecurringInvoice,
  resumeRecurringInvoice,
  updateRecurringInvoice,
} from '../src/revenue/recurring.js';
import { pauseContract } from '../src/service/contractPauses.js';
import { createContract, updateContract } from '../src/service/contracts.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
  saveSettings(ctx, {
    ...{ businessName: 'Fern', fromName: 'Sam', fromEmail: 'sam@fern.example' },
    ...{ postalAddress: '1 Road', timezone: 'Europe/London', defaultCurrency: 'GBP' },
  });
});

/** Goes on to this day, billing on the first day of each month on the way like SAM does. */
const goTo = async (day: string) => {
  while (ctx.now().toISOString().slice(0, 10) < day) {
    ctx.advance(DAY);
    await billRecurringInvoices(ctx, null);
  }
};
const line = (unitPrice: number) => [{ name: 'Care', quantity: 1, unitPrice, taxPercent: 20 }];
const report = (options: IncomeOptions = {}) =>
  incomeReport(ctx, options).months.map((m) => [
    ...[m.month, m.currency, m.start, m.new, m.more, m.less, m.ended, m.end],
  ]);

describe('income from contracts and repeat invoices', () => {
  it('follows a repeat invoice by what it billed, before tax, through a pause and an end', async () => {
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
    const sub = createRecurringInvoice(ctx, {
      ...{ contactId: ann.id, name: 'Care', unit: 'month', startDate: '2026-12-10' },
      lines: line(40),
    });
    await goTo('2027-01-05');
    updateRecurringInvoice(ctx, sub.id, { lines: line(50) });
    await goTo('2027-02-05');
    updateRecurringInvoice(ctx, sub.id, { lines: line(45) });
    await goTo('2027-03-05');
    pauseRecurringInvoice(ctx, sub.id);
    await goTo('2027-04-20');
    resumeRecurringInvoice(ctx, sub.id);
    await goTo('2027-06-15');
    cancelRecurringInvoice(ctx, sub.id);
    ctx.advance(DAY);
    expect(report({ months: 7 })).toEqual([
      ['2026-12', 'GBP', 0, 4000, 0, 0, 0, 4000],
      ['2027-01', 'GBP', 4000, 0, 1000, 0, 0, 5000],
      ['2027-02', 'GBP', 5000, 0, 0, 500, 0, 4500],
      ['2027-03', 'GBP', 4500, 0, 0, 0, 4500, 0],
      ['2027-04', 'GBP', 0, 0, 0, 0, 0, 0],
      ['2027-05', 'GBP', 0, 4500, 0, 0, 0, 4500],
      ['2027-06', 'GBP', 4500, 0, 0, 0, 4500, 0],
    ]);
    const behind = (month: string, what: Parameters<typeof incomeBehind>[1]['what']) =>
      incomeBehind(ctx, { months: 7, month, of: 'GBP', what });
    expect(behind('2027-05', 'new')).toEqual([
      {
        ...{ id: sub.id, kind: 'repeat invoice', name: 'Care', who: 'Ann' },
        ...{ contactId: ann.id, companyId: null, before: 0, after: 4500, again: true },
      },
    ]);
    expect(behind('2027-01', 'more')).toMatchObject([{ before: 4000, after: 5000 }]);
    expect(behind('2027-01', 'start')).toHaveLength(1);
    expect(behind('2027-06', 'end')).toEqual([]);
    expect(incomeReportFile(ctx, { months: 7 }).csv.split('\r\n')[1]).toBe(
      '2026-12,2026-12-31,GBP,0.00,40.00,0.00,0.00,0.00,40.00,1',
    );
  });

  it('shares a longer period out over its months, and waits for a bill that is due', async () => {
    const { id } = createContact(ctx, { email: 'b@mail.example' });
    createRecurringInvoice(ctx, {
      ...{ contactId: id, name: 'Year', unit: 'year', startDate: '2026-12-31' },
      lines: line(1200),
    });
    await goTo('2027-12-31');
    ctx.advance(DAY);
    expect(report({ months: 15 }).map((r) => r[7])).toEqual([0, ...Array<number>(14).fill(10000)]);
    // The second year's bill, taken back: nothing was billed for these days.
    const second = ctx.db.prepare("SELECT id FROM invoices WHERE period = '2027-12-31'").pluck();
    voidInvoice(ctx, second.get() as string);
    expect(report({ months: 2 }).map((r) => r[7])).toEqual([0, 0]);
    ctx.db.prepare("UPDATE recurring_invoices SET next_date = '2027-12-31'").run();
    expect(report({ months: 1 }).map((r) => r[7])).toEqual([10000]);
  });

  it('uses the price a contract had then, and changes currencies with one rate', async () => {
    const firm = createCompany(ctx, { name: 'Oak Ltd' });
    const contract = (more: object) =>
      createContract(ctx, {
        ...{ name: 'Support', companyId: firm.id, startsOn: '2026-11-15' },
        ...{ unit: 'hours', included: 5, period: 'month', ...more },
      });
    const a = contract({ monthly: 100, monthlyCurrency: 'GBP' });
    contract({ name: 'Euro', monthly: 60, monthlyCurrency: 'EUR', endsOn: '2027-01-20' });
    contract({ name: 'Free' });
    await goTo('2027-01-10');
    updateContract(ctx, a.id, { monthly: 130, monthlyCurrency: 'GBP' });
    pauseContract(ctx, a.id, { from: '2027-02-20', until: '2027-03-05', moveEnd: false });
    await goTo('2027-03-10');
    expect(report({ months: 5 })).toEqual([
      ['2026-11', 'EUR', 0, 6000, 0, 0, 0, 6000],
      ['2026-12', 'EUR', 6000, 0, 0, 0, 0, 6000],
      ['2027-01', 'EUR', 6000, 0, 0, 0, 6000, 0],
      ['2027-02', 'EUR', 0, 0, 0, 0, 0, 0],
      ['2027-03', 'EUR', 0, 0, 0, 0, 0, 0],
      ['2026-11', 'GBP', 0, 10000, 0, 0, 0, 10000],
      ['2026-12', 'GBP', 10000, 0, 0, 0, 0, 10000],
      ['2027-01', 'GBP', 10000, 0, 3000, 0, 0, 13000],
      ['2027-02', 'GBP', 13000, 0, 0, 0, 13000, 0],
      ['2027-03', 'GBP', 0, 13000, 0, 0, 0, 13000],
    ]);
    expect(incomeReport(ctx)).toMatchObject({ noValue: 1, rateOf: null, leftOut: [] });
    expect(incomeReport(ctx, { currency: 'GBP' })).toMatchObject({
      ...{ rateOf: '2027-03-10', leftOut: ['EUR'] },
    });
    setExchangeRate(ctx, { currency: 'EUR', rate: 1.2 });
    expect(report({ months: 5, currency: 'GBP' })[1]).toEqual([
      ...['2026-12', 'GBP', 15000, 0, 0, 0, 0, 15000],
    ]);
    expect(
      incomeBehind(ctx, { month: '2026-12', of: 'GBP', what: 'end', months: 5 })[0],
    ).toMatchObject({ who: 'Oak Ltd', companyId: firm.id, kind: 'contract' });
  });

  it('has no file of nothing', () => {
    expect(incomeReport(ctx).months).toEqual([]);
    expect(() => incomeReportFile(ctx)).toThrow('nothing in this report');
  });
});
