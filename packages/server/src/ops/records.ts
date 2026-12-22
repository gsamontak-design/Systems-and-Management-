import {
  addLinkKind,
  addRelation,
  addressLookup,
  contactLinks,
  customerMap,
  deleteLinkKind,
  deleteRelation,
  getPlace,
  historyReportFields,
  linkContacts,
  listLinkKinds,
  listRelations,
  previewRestore,
  relatedRecords,
  relationLinks,
  restoreRecords,
  setAddressLookup,
  setPlace,
  setRecordLink,
  unlinkContacts,
} from '@sam/core';
import { as, num, str, type Operation } from '../opkit.js';

/** Records brought back to a past moment, links between people and records, and the map. */
export const recordOps: Record<string, Operation> = {
  // ---- Bringing records back (as strict as archiving: it can take many out at once) ----
  previewRestore: { permission: 'delete', reads: true, run: (c, a) => previewRestore(c, as(a)) },
  restoreRecords: { permission: 'delete', run: (c, a) => restoreRecords(c, as(a)) },
  historyReportFields: { permission: 'read', reads: true, run: (c) => historyReportFields(c) },

  // ---- Links between people ----
  linkKinds: { permission: 'read', reads: true, run: (c) => listLinkKinds(c) },
  addLinkKind: { permission: 'configure', run: (c, a) => addLinkKind(c, as(a)) },
  deleteLinkKind: {
    permission: 'configure',
    run: (c, a) => {
      deleteLinkKind(c, str(a, 'id'));
      return listLinkKinds(c);
    },
  },
  contactLinks: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactLinks(c, str(a, 'contactId')),
  },
  linkContacts: { permission: 'write', run: (c, a) => linkContacts(c, as(a)) },
  unlinkContacts: {
    permission: 'write',
    run: (c, a) => unlinkContacts(c, str(a, 'contactId'), str(a, 'linkId')),
  },

  // ---- Links between the business's own kinds of record ----
  relations: { permission: 'read', reads: true, run: (c, a) => listRelations(c, str(a, 'object')) },
  addRelation: { permission: 'configure', run: (c, a) => addRelation(c, as(a)) },
  relationLinks: {
    permission: 'read',
    reads: true,
    run: (c, a) => relationLinks(c, str(a, 'id')),
  },
  deleteRelation: {
    permission: 'configure',
    run: (c, a) => {
      deleteRelation(c, str(a, 'id'), num(a, 'links'));
      return true;
    },
  },
  relatedRecords: {
    permission: 'read',
    reads: true,
    run: (c, a) => relatedRecords(c, str(a, 'recordId')),
  },
  setRecordLink: { permission: 'write', run: (c, a) => setRecordLink(c, as(a)) },

  // ---- Map ----
  customerMap: { permission: 'read', reads: true, run: (c, a) => customerMap(c, as(a)) },
  place: {
    permission: 'read',
    reads: true,
    run: (c, a) => getPlace(c, str(a, 'type') === 'company' ? 'company' : 'contact', str(a, 'id')),
  },
  setPlace: { permission: 'write', run: (c, a) => setPlace(c, as(a)) },
  addressLookup: { permission: 'read', reads: true, run: (c) => addressLookup(c) },
  setAddressLookup: { permission: 'configure', run: (c, a) => setAddressLookup(c, as(a)) },
};
