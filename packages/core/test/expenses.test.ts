import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { mergeCompanies } from '../src/crm/duplicates.js';
import { createProject } from '../src/crm/projects.js';
import {
  billExpenses,
  createExpense,
  deleteExpense,
  expenseTotals,
  getExpense,
  listExpenses,
  updateExpense,
} from '../src/revenue/expenses.js';
import { deleteInvoice, issueInvoice, voidInvoice } from '../src/revenue/invoices.js';
import { createSupplier } from '../src/revenue/suppliers.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const acme = createCompany(ctx, { name: 'Acme' });
  const project = createProject(ctx, { name: 'Shop fit', companyId: acme.id });
  return { ctx, acme, project };
}

describe('expenses', () => {
  it('are recorded, changed, listed and totalled by month and project', () => {
    const { ctx, acme, project } = setup();
    const supplier = createSupplier(ctx, { name: 'Timber yard' });
    const wood = createExpense(ctx, {
      amount: 120.5,
      category: 'Materials',
      projectId: project.id,
      supplierId: supplier.id,
      billable: true,
    });
    expect(wood).toMatchObject({
      amountCents: 12050,
      spentOn: '2026-12-03',
      companyName: 'Acme',
      supplierName: 'Timber yard',
      projectName: 'Shop fit',
    });
    createExpense(ctx, { amount: 9.99, category: 'Travel', spentOn: '2026-11-20' });
    createExpense(ctx, { amount: 5, category: 'Travel', currency: 'eur', projectId: project.id });
    expect(updateExpense(ctx, wood.id, { amount: 100, note: 'Oak' })).toMatchObject({
      amountCents: 10000,
      note: 'Oak',
      category: 'Materials',
    });
    expect(expenseTotals(ctx)).toEqual({
      byMonth: [
        { month: '2026-12', currency: 'EUR', totalCents: 500, billableCents: 0 },
        { month: '2026-12', currency: 'USD', totalCents: 10000, billableCents: 10000 },
        { month: '2026-11', currency: 'USD', totalCents: 999, billableCents: 0 },
      ],
      byProject: [
        {
          projectId: project.id,
          projectName: 'Shop fit',
          currency: 'EUR',
          totalCents: 500,
          billableCents: 0,
        },
        {
          projectId: project.id,
          projectName: 'Shop fit',
          currency: 'USD',
          totalCents: 10000,
          billableCents: 10000,
        },
      ],
    });
    expect(listExpenses(ctx, { projectId: project.id })).toHaveLength(2);
    expect(listExpenses(ctx, { to: '2026-11-30' })).toHaveLength(1);
    expect(listExpenses(ctx, { supplierId: supplier.id, companyId: acme.id })).toHaveLength(1);
    expect(expenseTotals(ctx, { from: '2027-01-01' })).toEqual({ byMonth: [], byProject: [] });
    expect(() => createExpense(ctx, { amount: 0, category: 'x' })).toThrow(/more than zero/);
    expect(() => createExpense(ctx, { amount: 1, category: 'x', supplierId: 'no' })).toThrow(
      /not found/,
    );
    deleteExpense(ctx, wood.id);
    expect(() => getExpense(ctx, wood.id)).toThrow(/not found/);
  });

  it('go on an invoice once, and are billable again if it is deleted or voided', () => {
    const { ctx, acme, project } = setup();
    const add = (amount: number, more = {}) =>
      createExpense(ctx, { amount, category: 'Materials', billable: true, ...more });
    const a = add(10, { companyId: acme.id, note: 'Paint' });
    const b = add(20.25, { projectId: project.id });
    const invoice = billExpenses(ctx, [a.id, b.id, a.id]);
    expect(invoice).toMatchObject({ companyId: acme.id, totalCents: 3025, status: 'draft' });
    expect(getExpense(ctx, a.id).invoiceNumber).toBe(invoice.number);
    expect(() => billExpenses(ctx, [a.id])).toThrow(/already on an invoice/);
    expect(() => updateExpense(ctx, a.id, { amount: 1 })).toThrow(/already on an invoice/);
    expect(() => {
      deleteExpense(ctx, a.id);
    }).toThrow(/already on an invoice/);
    deleteInvoice(ctx, invoice.id);
    const second = billExpenses(ctx, [a.id]);
    issueInvoice(ctx, second.id);
    voidInvoice(ctx, second.id);
    expect(getExpense(ctx, a.id).invoiceId).toBeNull();
    expect(billExpenses(ctx, [a.id]).totalCents).toBe(1000);
  });

  it('are billed for one customer and currency at a time', () => {
    const { ctx, acme } = setup();
    const bob = createContact(ctx, { email: 'bob@mail.example' });
    const forBob = createProject(ctx, { name: 'Garden', contactId: bob.id });
    const add = (more = {}) =>
      createExpense(ctx, { amount: 10, category: 'Plants', billable: true, ...more }).id;
    const acmes = add({ companyId: acme.id });
    const bobs = add({ projectId: forBob.id });
    expect(() => billExpenses(ctx, [add({ billable: false })])).toThrow(/Only billable/);
    expect(() => billExpenses(ctx, [add()])).toThrow(/which company/);
    expect(() => billExpenses(ctx, [acmes, bobs])).toThrow(/one customer/);
    expect(() => billExpenses(ctx, [acmes, add({ companyId: acme.id, currency: 'EUR' })])).toThrow(
      /one currency/,
    );
    expect(() => billExpenses(ctx, [])).toThrow(/Invalid/);
    expect(billExpenses(ctx, [bobs]).contactId).toBe(bob.id);
    const twin = createCompany(ctx, { name: 'Acme Ltd' });
    mergeCompanies(ctx, twin.id, acme.id);
    expect(getExpense(ctx, acmes).companyId).toBe(twin.id);
  });
});
