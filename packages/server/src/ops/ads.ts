import {
  AD_COMPANIES,
  AD_GOALS,
  adHandover,
  adResults,
  checkAdCustomers,
  dataExportStatus,
  defaultCurrency,
  deleteAdPlan,
  exportAdCustomers,
  exportDataNow,
  importDesign,
  incomeBehind,
  incomeReport,
  incomeReportFile,
  listAdPlans,
  macPageReader,
  readAdReport,
  saveAdPlan,
  saveAdReport,
  saveDataExport,
  suggestAdTexts,
} from '@sam/core';
import { as, modelOf, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

const OUT = 'Data can only be written to files';

/** Ads, what contracts bring in, data for a warehouse, and designs made elsewhere. */
export const adOps: Record<string, Operation> = {
  adPlans: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      companies: AD_COMPANIES,
      goals: AD_GOALS,
      currency: defaultCurrency(c),
      plans: listAdPlans(c).map((p) => ({ ...p, results: adResults(c, p.id) })),
    }),
  },
  saveAdPlan: {
    permission: 'write',
    run: (c, a) => saveAdPlan(c, optStr(a, 'id') ?? null, as(obj(a, 'plan'))),
  },
  deleteAdPlan: {
    permission: 'write',
    run: (c, a) => {
      deleteAdPlan(c, str(a, 'id'));
    },
  },
  adHandover: { permission: 'read', reads: true, run: (c, a) => adHandover(c, str(a, 'id')) },
  suggestAdTexts: {
    permission: 'write',
    run: (c, a, { options }) => suggestAdTexts(c, modelOf(options), a),
  },
  readAdReport: { permission: 'write', reads: true, run: (c, a) => readAdReport(c, as(a)) },
  saveAdReport: { permission: 'write', run: (c, a) => saveAdReport(c, as(a)) },
  adCustomers: { permission: 'write', reads: true, run: (c) => checkAdCustomers(c) },
  exportAdCustomers: { permission: 'write', run: (c, a) => exportAdCustomers(c, a.conversion) },

  incomeReport: { permission: 'read', reads: true, run: (c, a) => incomeReport(c, as(a)) },
  incomeBehind: { permission: 'read', reads: true, run: (c, a) => incomeBehind(c, as(a)) },
  incomeReportFile: { permission: 'read', reads: true, run: (c, a) => incomeReportFile(c, as(a)) },

  dataExport: { permission: 'manage_team', reads: true, run: (c) => dataExportStatus(c) },
  /** Files with all the business's data: only the owner says where they go. */
  saveDataExport: {
    permission: 'manage_team',
    run: (c, a, { options }) =>
      saveDataExport(c, workspaceOf(options, OUT), a.export === null ? null : as(obj(a, 'export'))),
  },
  exportDataNow: {
    permission: 'manage_team',
    run: (c, _a, { options }) => exportDataNow(c, workspaceOf(options, OUT)),
  },

  importDesign: {
    permission: 'write',
    reads: true,
    run: (_c, a, { options }) =>
      importDesign(
        a,
        options.readers?.page ??
          ((b, n) =>
            macPageReader(workspaceOf(options, 'A PDF can only be read').path('data'))(b, n)),
      ),
  },
};
