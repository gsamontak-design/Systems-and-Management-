import {
  addKnowledgeFile,
  createLookupTable,
  createLookupTableFromCsv,
  deleteKnowledgeFile,
  deleteLookupRow,
  deleteLookupTable,
  deleteSharedValue,
  exportLookupTable,
  getLookupTable,
  importLookupRows,
  listKnowledgeFiles,
  listLookupRows,
  listLookupTables,
  listSharedValues,
  saveLookupRow,
  saveSharedValue,
  setKnowledgeFileAudience,
  updateLookupTable,
} from '@sam/core';
import { as, obj, optNum, optStr, str, type Operation } from '../opkit.js';

/**
 * What automations and the AI look things up in: tables, shared values and files. A file's
 * text travels as `data`, which the activity log leaves out.
 */
export const automationDataOps: Record<string, Operation> = {
  lookupTables: { permission: 'read', reads: true, run: (c) => listLookupTables(c) },
  lookupTable: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const table = getLookupTable(c, str(a, 'id'));
      const search = optStr(a, 'search');
      const offset = optNum(a, 'offset');
      return {
        table,
        ...listLookupRows(c, table.id, {
          ...(search === undefined ? {} : { search }),
          ...(offset === undefined ? {} : { offset }),
        }),
      };
    },
  },
  createLookupTable: {
    permission: 'automate',
    run: (c, a) => {
      const data = optStr(a, 'data');
      return data === undefined
        ? createLookupTable(c, { name: str(a, 'name'), columns: as(a.columns) })
        : createLookupTableFromCsv(c, str(a, 'name'), data);
    },
  },
  updateLookupTable: {
    permission: 'automate',
    run: (c, a) => updateLookupTable(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteLookupTable: {
    permission: 'automate',
    run: (c, a) => {
      deleteLookupTable(c, str(a, 'id'));
    },
  },
  saveLookupRow: {
    permission: 'automate',
    run: (c, a) => saveLookupRow(c, str(a, 'tableId'), as(obj(a, 'values')), optStr(a, 'id')),
  },
  deleteLookupRow: {
    permission: 'automate',
    run: (c, a) => {
      deleteLookupRow(c, str(a, 'tableId'), str(a, 'id'));
    },
  },
  importLookupRows: {
    permission: 'automate',
    run: (c, a) =>
      importLookupRows(c, str(a, 'id'), str(a, 'data'), { replace: a.replace === true }),
  },
  // Not marked as only reading, so taking a whole table out is in the activity log.
  exportLookupTable: { permission: 'read', run: (c, a) => exportLookupTable(c, str(a, 'id')) },

  sharedValues: { permission: 'read', reads: true, run: (c) => listSharedValues(c) },
  saveSharedValue: {
    permission: 'automate',
    run: (c, a) => saveSharedValue(c, { name: str(a, 'name'), value: str(a, 'value') }),
  },
  deleteSharedValue: {
    permission: 'automate',
    run: (c, a) => {
      deleteSharedValue(c, str(a, 'name'));
    },
  },

  knowledgeFiles: { permission: 'read', reads: true, run: (c) => listKnowledgeFiles(c) },
  addKnowledgeFile: {
    permission: 'write',
    run: (c, a) =>
      addKnowledgeFile(c, {
        name: str(a, 'name'),
        data: optStr(a, 'data') ?? '',
        audience: as(str(a, 'audience')),
      }),
  },
  setKnowledgeFileAudience: {
    permission: 'write',
    run: (c, a) => setKnowledgeFileAudience(c, str(a, 'id'), as(str(a, 'audience'))),
  },
  deleteKnowledgeFile: {
    permission: 'write',
    run: (c, a) => {
      deleteKnowledgeFile(c, str(a, 'id'));
    },
  },
};
