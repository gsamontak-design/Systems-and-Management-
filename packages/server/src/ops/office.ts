import { z } from 'zod';
import {
  addStatusUpdate,
  billExpenses,
  cancelPurchaseOrder,
  createChangeRequest,
  createContract,
  createExpense,
  createFileLink,
  createPurchaseOrder,
  createStatusService,
  createSupplier,
  customerHealth,
  decideChangeRequest,
  deleteChangeRequest,
  deleteContract,
  deleteExpenseAndReceipt,
  deletePurchaseOrder,
  deleteStatusIncident,
  deleteStatusService,
  expenseTotals,
  fileLinkOpens,
  finishChangeRequest,
  getChangeRequest,
  getContract,
  getPurchaseOrder,
  listChangeRequests,
  listContracts,
  listCustomerHealth,
  listExpenses,
  listFileLinks,
  listPurchaseOrders,
  listStatusIncidents,
  listStatusServices,
  listStock,
  listSuppliers,
  openStatusIncident,
  placePurchaseOrder,
  publishFileLinks,
  publishStatusPage,
  receivePurchaseOrder,
  recordStockMovement,
  requestChangeApproval,
  saveStockSettings,
  statusPageUrl,
  stockMovements,
  turnOffFileLink,
  updateChangeRequest,
  updateContract,
  updateExpense,
  updatePurchaseOrder,
  updateStatusService,
  updateSupplier,
  type Ctx,
} from '@sam/core';
import { as, checked, goLive, obj, optNum, optStr, str, workspaceOf } from '../opkit.js';
import type { Operation } from '../opkit.js';

const customerType = z.enum(['contact', 'company']);

/** Everything the status screen shows, after telling the relay about a change. */
async function statusChanged(c: Ctx) {
  const live = await goLive(c, (x) => publishStatusPage(x));
  return { ...statusPage(c), live };
}
const statusPage = (c: Ctx) => ({
  url: statusPageUrl(c),
  services: listStatusServices(c),
  incidents: listStatusIncidents(c),
});

const NO_FILES = 'Documents can only be shared';

/**
 * Running the business behind the scenes: service contracts, suppliers and stock, change
 * requests, the status page, expenses, customer health and tracked documents.
 */
export const officeOps: Record<string, Operation> = {
  // ---- Service contracts ----
  contracts: { permission: 'read', reads: true, run: (c, a) => listContracts(c, as(a)) },
  contract: { permission: 'read', reads: true, run: (c, a) => getContract(c, str(a, 'id')) },
  createContract: { permission: 'write', run: (c, a) => createContract(c, as(obj(a, 'contract'))) },
  updateContract: {
    permission: 'write',
    run: (c, a) => updateContract(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteContract: {
    permission: 'delete',
    run: (c, a) => {
      deleteContract(c, str(a, 'id'));
    },
  },

  // ---- Suppliers, stock and purchase orders ----
  suppliers: {
    permission: 'read',
    reads: true,
    run: (c, a) => listSuppliers(c, { includeArchived: a.includeArchived === true }),
  },
  createSupplier: { permission: 'write', run: (c, a) => createSupplier(c, as(obj(a, 'supplier'))) },
  updateSupplier: {
    permission: 'write',
    run: (c, a) => updateSupplier(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  stock: { permission: 'read', reads: true, run: (c) => listStock(c) },
  stockMovements: {
    permission: 'read',
    reads: true,
    run: (c, a) => stockMovements(c, str(a, 'productId')),
  },
  saveStockSettings: {
    permission: 'write',
    run: (c, a) => saveStockSettings(c, str(a, 'productId'), as(obj(a, 'settings'))),
  },
  recordStockMovement: {
    permission: 'write',
    run: (c, a) => recordStockMovement(c, as(obj(a, 'movement'))),
  },
  purchaseOrders: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const supplierId = optStr(a, 'supplierId');
      return listPurchaseOrders(c, supplierId === undefined ? {} : { supplierId });
    },
  },
  purchaseOrder: {
    permission: 'read',
    reads: true,
    run: (c, a) => getPurchaseOrder(c, str(a, 'id')),
  },
  createPurchaseOrder: {
    permission: 'write',
    run: (c, a) => createPurchaseOrder(c, as(obj(a, 'order'))),
  },
  updatePurchaseOrder: {
    permission: 'write',
    run: (c, a) => updatePurchaseOrder(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  placePurchaseOrder: { permission: 'write', run: (c, a) => placePurchaseOrder(c, str(a, 'id')) },
  receivePurchaseOrder: {
    permission: 'write',
    run: (c, a) => receivePurchaseOrder(c, str(a, 'id'), as(a.lines)),
  },
  cancelPurchaseOrder: { permission: 'write', run: (c, a) => cancelPurchaseOrder(c, str(a, 'id')) },
  deletePurchaseOrder: {
    permission: 'delete',
    run: (c, a) => {
      deletePurchaseOrder(c, str(a, 'id'));
    },
  },

  // ---- Change requests ----
  changeRequests: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const ticketId = optStr(a, 'ticketId');
      return listChangeRequests(c, ticketId === undefined ? {} : { ticketId });
    },
  },
  changeRequest: {
    permission: 'read',
    reads: true,
    run: (c, a) => getChangeRequest(c, str(a, 'id')),
  },
  createChangeRequest: {
    permission: 'write',
    run: (c, a) => createChangeRequest(c, as(obj(a, 'change'))),
  },
  updateChangeRequest: {
    permission: 'write',
    run: (c, a) => updateChangeRequest(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  requestChangeApproval: {
    permission: 'write',
    run: (c, a, { user }) => requestChangeApproval(c, user, str(a, 'id')),
  },
  decideChangeRequest: {
    permission: 'configure',
    run: (c, a, { user }) =>
      decideChangeRequest(c, user, str(a, 'id'), {
        decision: as(a.decision),
        note: optStr(a, 'note') ?? null,
      }),
  },
  finishChangeRequest: {
    permission: 'write',
    run: (c, a, { user }) =>
      finishChangeRequest(c, user, str(a, 'id'), {
        outcome: as(a.outcome),
        note: optStr(a, 'note') ?? null,
      }),
  },
  deleteChangeRequest: {
    permission: 'delete',
    run: (c, a) => {
      deleteChangeRequest(c, str(a, 'id'));
    },
  },

  // ---- Status page (everything here is public) ----
  statusPage: { permission: 'read', reads: true, run: (c) => statusPage(c) },
  createStatusService: {
    permission: 'write',
    run: (c, a) => {
      createStatusService(c, as(obj(a, 'service')));
      return statusChanged(c);
    },
  },
  updateStatusService: {
    permission: 'write',
    run: (c, a) => {
      updateStatusService(c, str(a, 'id'), as(obj(a, 'patch')));
      return statusChanged(c);
    },
  },
  deleteStatusService: {
    permission: 'delete',
    run: (c, a) => {
      deleteStatusService(c, str(a, 'id'));
      return statusChanged(c);
    },
  },
  openStatusIncident: {
    permission: 'write',
    run: (c, a) => {
      openStatusIncident(c, as(obj(a, 'incident')));
      return statusChanged(c);
    },
  },
  addStatusUpdate: {
    permission: 'write',
    run: (c, a) => {
      addStatusUpdate(c, str(a, 'id'), as(obj(a, 'update')));
      return statusChanged(c);
    },
  },
  deleteStatusIncident: {
    permission: 'delete',
    run: (c, a) => {
      deleteStatusIncident(c, str(a, 'id'));
      return statusChanged(c);
    },
  },

  // ---- Expenses ----
  expenses: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({ expenses: listExpenses(c, as(a)), totals: expenseTotals(c, as(a)) }),
  },
  createExpense: { permission: 'write', run: (c, a) => createExpense(c, as(obj(a, 'expense'))) },
  updateExpense: {
    permission: 'write',
    run: (c, a) => updateExpense(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteExpense: {
    permission: 'delete',
    run: (c, a, { options }) => {
      deleteExpenseAndReceipt(c, options.workspace, str(a, 'id'));
    },
  },
  billExpenses: { permission: 'write', run: (c, a) => billExpenses(c, as(a.ids)) },

  // ---- Customer health ----
  customersHealth: { permission: 'read', reads: true, run: (c) => listCustomerHealth(c) },
  customerHealth: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      customerHealth(c, checked(customerType, a.type, 'kind of customer'), str(a, 'id')),
  },

  // ---- Tracked documents ----
  fileLinks: { permission: 'read', reads: true, run: (c, a) => listFileLinks(c, str(a, 'fileId')) },
  fileLinkOpens: {
    permission: 'read',
    reads: true,
    run: (c, a) => fileLinkOpens(c, str(a, 'id')),
  },
  createFileLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const workspace = workspaceOf(options, NO_FILES);
      const days = optNum(a, 'days');
      const link = createFileLink(c, str(a, 'fileId'), days === undefined ? {} : { days });
      return { link, live: await goLive(c, (x) => publishFileLinks(x, workspace)) };
    },
  },
  turnOffFileLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const link = turnOffFileLink(c, str(a, 'id'));
      const workspace = workspaceOf(options, NO_FILES);
      return { link, live: await goLive(c, (x) => publishFileLinks(x, workspace)) };
    },
  },
};
