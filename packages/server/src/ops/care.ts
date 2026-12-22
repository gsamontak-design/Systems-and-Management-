import {
  aiReviewSteps,
  aiStopped,
  assignOwner,
  changeLabels,
  customFieldUses,
  dataQuality,
  dataQualityRecords,
  deleteCustomField,
  listLabels,
  mergeMany,
  previewAiUndo,
  setAiStopped,
  undoAiChanges,
  updateCustomField,
} from '@sam/core';
import { as, bool, obj, str, type Operation } from '../opkit.js';

/** Looking after the data (quality, duplicates, labels, fields) and keeping AI in check. */
export const careOps: Record<string, Operation> = {
  // ---- Data quality ----
  dataQuality: { permission: 'read', reads: true, run: (c, a) => dataQuality(c, as(a)) },
  dataQualityRecords: {
    permission: 'read',
    reads: true,
    run: (c, a) => dataQualityRecords(c, as(a)),
  },
  assignOwner: { permission: 'write', run: (c, a) => assignOwner(c, as(a)) },

  // ---- Many duplicates at once (companies as strictly as one by one) ----
  mergeManyContacts: {
    permission: 'write',
    run: (c, a) => mergeMany(c, as({ groups: a.groups, type: 'contact' })),
  },
  mergeManyCompanies: {
    permission: 'delete',
    run: (c, a) => mergeMany(c, as({ groups: a.groups, type: 'company' })),
  },

  // ---- Labels ----
  labels: { permission: 'read', reads: true, run: (c, a) => listLabels(c, as(str(a, 'type'))) },
  changeLabels: { permission: 'write', run: (c, a) => changeLabels(c, as(a)) },

  // ---- Changing and deleting custom fields ----
  customFieldUses: {
    permission: 'read',
    reads: true,
    run: (c, a) => customFieldUses(c, str(a, 'id')),
  },
  updateCustomField: {
    permission: 'configure',
    run: (c, a) => updateCustomField(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteCustomField: {
    permission: 'configure',
    run: (c, a) => deleteCustomField(c, str(a, 'id')),
  },

  // ---- Keeping AI in check ----
  previewAiUndo: { permission: 'read', reads: true, run: (c, a) => previewAiUndo(c, as(a)) },
  undoAiChanges: { permission: 'write', run: (c, a) => undoAiChanges(c, as(a)) },
  aiStopped: { permission: 'read', reads: true, run: (c) => aiStopped(c) },
  setAiStopped: {
    permission: 'configure',
    run: (c, a) => setAiStopped(c, bool(a, 'stopped')),
  },
  /** The steps of an automation that send words the AI wrote. */
  aiReviewSteps: { permission: 'read', reads: true, run: (c, a) => aiReviewSteps(c, a.definition) },
};
