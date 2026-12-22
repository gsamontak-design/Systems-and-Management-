import { z } from 'zod';
import {
  allowEmailAgain,
  attachFile,
  canDeleteFile,
  deleteFile,
  listFiles,
  marketingEmail,
  marketingSuppression,
  recordHistory,
  publishFileLinks,
  readRecordFile,
  companyTimeline,
  companyTotals,
  dealTimeline,
  getDeal,
  defaultCurrency,
  toHomeCents,
  getPipeline,
  listInvoices,
  listNotes,
  listQuotes,
  listTasks,
  createProject,
  deleteProject,
  getProject,
  listProjects,
  projectFromDeal,
  projectTasks,
  updateProject,
  contactMergeHistory,
  countContacts,
  createCompany,
  createPipeline,
  createPlaybook,
  EXPORT_KINDS,
  exportCsv,
  bulkContacts,
  getStuckDays,
  getLostReasons,
  saveLostReasons,
  lostReasonReport,
  dealContacts,
  addDealContact,
  setDealContactRole,
  removeDealContact,
  contactDeals,
  findDuplicateCompanies,
  mergeCompanies,
  saveStuckDays,
  stuckDeals,
  salesGoals,
  saveGoal,
  copyLastGoals,
  deleteGoal,
  dealChanges,
  listSavedViews,
  saveView,
  deleteSavedView,
  eraseContact,
  exportContactData,
  companyBranches,
  getStageRules,
  saveStageRules,
  deletePlaybook,
  getPlaybook,
  listPlaybooks,
  runPlaybook,
  updatePlaybook,
  createSegment,
  defineCustomField,
  deleteNote,
  deleteSegment,
  deleteTask,
  findDuplicateContacts,
  getCompany,
  getContact,
  getLeadRotation,
  getSegment,
  getSubscription,
  importCompanies,
  importContacts,
  importCustomFields,
  importDeals,
  IMPORT_KINDS,
  listCompanies,
  listContacts,
  listCustomFields,
  OBJECT_TYPES,
  isAway,
  listSegments,
  mergeContacts,
  parseCsv,
  saveLeadRotation,
  queryContacts,
  searchRecords,
  addToList,
  contactLists,
  createHandPickedList,
  removeFromList,
  segmentMembers,
  saveAsList,
  segmentSize,
  similarPeople,
  setDealArchived,
  setCompanyArchived,
  subscribe,
  suggestMapping,
  suppressionReason,
  unsubscribe,
  unsuppress,
  updateCompany,
  updateNote,
  updateSegment,
  updateTask,
  type Ctx,
  sharedFileIds,
} from '@sam/core';
import {
  as,
  bool,
  checked,
  Download,
  goLive,
  obj,
  optNum,
  optStr,
  str,
  workspaceOf,
  type Operation,
} from '../opkit.js';
import { pushNow } from '../portalPush.js';

const channel = z.enum(['email', 'sms', 'whatsapp']);
const objectType = z.enum(OBJECT_TYPES);
const csvInput = z.string().min(1).max(5_000_000);

function consentFor(c: Ctx, contactId: string) {
  const contact = getContact(c, contactId);
  return (['email', 'sms', 'whatsapp'] as const).map((ch) => {
    const address = ch === 'email' ? marketingEmail(c, contact) : contact.phone;
    return {
      channel: ch,
      address,
      subscription: getSubscription(c, contactId, ch),
      suppressed:
        address === null
          ? null
          : ch === 'email'
            ? marketingSuppression(c, contact)
            : suppressionReason(c, ch, address),
    };
  });
}

/** Companies, lists (segments), importing, duplicates, custom fields and consent. */
export const crmOps: Record<string, Operation> = {
  // ---- Export to a spreadsheet (admins only: it is all the business's data) ----
  bulkContacts: {
    permission: 'write',
    run: (c, a) => bulkContacts(c, as(a)),
  },
  stuckDays: { permission: 'read', reads: true, run: (c) => getStuckDays(c) },
  saveStuckDays: { permission: 'configure', run: (c, a) => saveStuckDays(c, obj(a, 'days')) },
  stuckDeals: { permission: 'read', reads: true, run: (c) => stuckDeals(c) },

  // ---- Sales goals, saved views and what changed ----
  salesGoals: { permission: 'read', reads: true, run: (c, a) => salesGoals(c, optStr(a, 'month')) },
  saveGoal: {
    permission: 'configure',
    run: (c, a) => {
      saveGoal(c, as(obj(a, 'goal')));
    },
  },
  copyLastGoals: { permission: 'configure', run: (c, a) => copyLastGoals(c, str(a, 'month')) },
  deleteGoal: {
    permission: 'configure',
    run: (c, a) => {
      deleteGoal(c, str(a, 'id'));
    },
  },
  dealChanges: {
    permission: 'read',
    reads: true,
    run: (c, a) => dealChanges(c, optNum(a, 'days')),
  },
  savedViews: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => listSavedViews(c, a.screen === 'tickets' ? 'tickets' : 'deals', user),
  },
  saveView: { permission: 'write', run: (c, a, { user }) => saveView(c, as(obj(a, 'view')), user) },
  deleteSavedView: {
    permission: 'write',
    run: (c, a, { user }) => {
      deleteSavedView(c, str(a, 'id'), user);
    },
  },

  // ---- Privacy requests for one person (owners and admins) ----
  exportContactData: {
    permission: 'configure',
    run: (c, a, { options }) => exportContactData(c, str(a, 'id'), options.workspace),
  },
  eraseContact: {
    permission: 'configure',
    run: async (c, a, { options }) => {
      const { workspace } = options;
      const done = eraseContact(c, str(a, 'id'), str(a, 'confirmation'), workspace);
      // Files of theirs that were shared by link go from the relay too.
      if (workspace !== undefined) await goLive(c, (x) => publishFileLinks(x, workspace));
      await pushNow(c, options);
      return done;
    },
  },

  /** Who changed which field of a contact, company or deal, newest first. */
  history: { permission: 'read', reads: true, run: (c, a) => recordHistory(c, as(a)) },

  // ---- Files on contacts, companies, deals and tickets ----
  attachFile: {
    permission: 'write',
    run: (c, a, { options }) =>
      attachFile(c, workspaceOf(options, 'Files can only be added'), as(a)),
  },
  files: {
    permission: 'read',
    reads: true,
    /** Each with whether this person may delete it (the screen shows Delete only then). */
    run: (c, a, { user }) =>
      listFiles(c, as(str(a, 'recordType')), str(a, 'recordId')).map((f) => ({
        ...f,
        canDelete: canDeleteFile(f, user),
      })),
  },
  /** Sent as a download (never shown in the browser), not as JSON. */
  downloadFile: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const { file, bytes } = readRecordFile(
        c,
        workspaceOf(options, 'Files can only be opened'),
        str(a, 'id'),
      );
      return new Download(file.name, bytes);
    },
  },
  deleteFile: {
    permission: 'write',
    run: async (c, a, { user, options }) => {
      const workspace = workspaceOf(options, 'Files can only be deleted');
      const inPortal = sharedFileIds(c, [str(a, 'id')]).length > 0;
      deleteFile(c, workspace, str(a, 'id'), user);
      await goLive(c, (x) => publishFileLinks(x, workspace));
      if (inPortal) await pushNow(c, options);
    },
  },
  exportCsv: {
    permission: 'configure',
    reads: true,
    run: (c, a) =>
      exportCsv(
        c,
        checked(z.enum(EXPORT_KINDS), a.kind, 'kind'),
        typeof a.segmentId === 'string' ? { segmentId: a.segmentId } : {},
      ),
  },

  // ---- Why deals are lost ----
  lostReasons: { permission: 'read', reads: true, run: (c) => getLostReasons(c) },
  saveLostReasons: {
    permission: 'configure',
    run: (c, a) => saveLostReasons(c, a.reasons),
  },
  lostReasonReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => lostReasonReport(c, as(obj(a, 'period'))),
  },

  // ---- People on a deal ----
  dealContacts: {
    permission: 'read',
    reads: true,
    run: (c, a) => dealContacts(c, str(a, 'dealId')),
  },
  addDealContact: {
    permission: 'write',
    run: (c, a) =>
      addDealContact(c, str(a, 'dealId'), str(a, 'contactId'), optStr(a, 'role') ?? 'other'),
  },
  setDealContactRole: {
    permission: 'write',
    run: (c, a) => setDealContactRole(c, str(a, 'dealId'), str(a, 'contactId'), str(a, 'role')),
  },
  removeDealContact: {
    permission: 'write',
    run: (c, a) => removeDealContact(c, str(a, 'dealId'), str(a, 'contactId')),
  },
  /** One deal's page: its details, people, notes, tasks, quotes, invoices and timeline. */
  dealPage: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const deal = getDeal(c, str(a, 'id'));
      const home = defaultCurrency(c);
      return {
        deal,
        // The amount in the home currency, at the rate on the deal's close date.
        home:
          deal.amountCents === null || deal.currency === home
            ? null
            : {
                currency: home,
                amountCents: toHomeCents(
                  c,
                  deal.amountCents,
                  deal.currency,
                  deal.closeDate ?? deal.closedAt?.slice(0, 10) ?? deal.createdAt.slice(0, 10),
                ),
              },
        pipeline: getPipeline(c, deal.pipelineId),
        company: deal.companyId === null ? null : getCompany(c, deal.companyId),
        people: dealContacts(c, deal.id),
        notes: listNotes(c, { dealId: deal.id }),
        tasks: listTasks(c, { dealId: deal.id, limit: 100 }).items,
        quotes: listQuotes(c, { dealId: deal.id }),
        invoices: listInvoices(c, { dealId: deal.id }),
        timeline: dealTimeline(c, deal.id, { limit: 50 }),
      };
    },
  },
  contactDeals: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactDeals(c, str(a, 'contactId')),
  },

  // ---- What deals need before each stage ----
  stageRules: { permission: 'read', reads: true, run: (c) => getStageRules(c) },
  saveStageRules: {
    permission: 'configure',
    run: (c, a) => saveStageRules(c, obj(a, 'rules')),
  },

  // ---- Call scripts ----
  playbooks: { permission: 'read', reads: true, run: (c) => listPlaybooks(c) },
  playbook: { permission: 'read', reads: true, run: (c, a) => getPlaybook(c, str(a, 'id')) },
  createPlaybook: {
    permission: 'configure',
    run: (c, a) => createPlaybook(c, as(obj(a, 'playbook'))),
  },
  updatePlaybook: {
    permission: 'configure',
    run: (c, a) => updatePlaybook(c, str(a, 'id'), as(obj(a, 'playbook'))),
  },
  deletePlaybook: {
    permission: 'configure',
    run: (c, a) => {
      deletePlaybook(c, str(a, 'id'));
    },
  },
  runPlaybook: {
    permission: 'write',
    run: (c, a) => runPlaybook(c, str(a, 'id'), str(a, 'contactId'), as(obj(a, 'run'))),
  },

  // ---- Owners ----
  /** Everyone who can own records (active team members), and which one is asking. */
  teamMembers: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      members: (
        c.db
          .prepare('SELECT id, name FROM users WHERE disabled_at IS NULL ORDER BY name, id')
          .all() as { id: string; name: string }[]
      ).map((u) => ({ ...u, away: isAway(c, u.id) })),
      meId: c.actor?.kind === 'user' ? c.actor.id : null,
    }),
  },
  leadRotation: { permission: 'manage_team', reads: true, run: (c) => getLeadRotation(c) },
  saveLeadRotation: {
    permission: 'manage_team',
    run: (c, a) => saveLeadRotation(c, as(a)),
  },

  // ---- Companies ----
  /** Each company comes with its live totals (people, deal values, open tickets, last activity). */
  companies: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const page = listCompanies(c, as(a));
      const totals = companyTotals(
        c,
        page.items.map((co) => co.id),
      );
      return { ...page, items: page.items.map((co) => ({ ...co, totals: totals[co.id] })) };
    },
  },
  company: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const id = str(a, 'id');
      const company = getCompany(c, id);
      return {
        company,
        parent: company.parentId === null ? null : getCompany(c, company.parentId),
        branches: companyBranches(c, id),
        totals: companyTotals(c, [id])[id],
        contacts: listContacts(c, { companyId: id, limit: 200 }).items,
        timeline: companyTimeline(c, id, { limit: 50 }),
      };
    },
  },
  createCompany: { permission: 'write', run: (c, a) => createCompany(c, as(obj(a, 'company'))) },
  updateCompany: {
    permission: 'write',
    run: (c, a) => updateCompany(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  archiveCompany: {
    permission: 'write',
    run: (c, a) => setCompanyArchived(c, str(a, 'id'), bool(a, 'archived')),
  },

  // ---- Lists (segments) ----
  segments: {
    permission: 'read',
    reads: true,
    run: (c) => listSegments(c).map((s) => ({ ...s, size: segmentSize(c, s.id) })),
  },
  segment: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const id = str(a, 'id');
      return { segment: getSegment(c, id), members: segmentMembers(c, id, { limit: 200 }) };
    },
  },
  previewFilter: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      count: countContacts(c, a.filter),
      sample: queryContacts(c, a.filter, { limit: 10 }).items,
    }),
  },
  createSegment: { permission: 'write', run: (c, a) => createSegment(c, as(obj(a, 'segment'))) },
  createHandPickedList: {
    permission: 'write',
    run: (c, a) => createHandPickedList(c, as(a)),
  },
  addToList: { permission: 'write', run: (c, a) => addToList(c, as(a)) },
  removeFromList: { permission: 'write', run: (c, a) => removeFromList(c, as(a)) },
  contactLists: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactLists(c, str(a, 'contactId')),
  },
  similarPeople: {
    permission: 'read',
    reads: true,
    run: (c, a) => similarPeople(c, as(a)),
  },
  saveSimilarList: {
    permission: 'write',
    run: (c, a) => saveAsList(c, { name: str(a, 'name'), contactIds: as(a.contactIds) }),
  },
  updateSegment: {
    permission: 'write',
    run: (c, a) => updateSegment(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteSegment: {
    permission: 'write',
    run: (c, a) => {
      deleteSegment(c, str(a, 'id'));
    },
  },

  // ---- Importing ----
  importPreview: {
    permission: 'write',
    reads: true,
    run: (c, a) => {
      const rows = parseCsv(checked(csvInput, a.csv, 'file'));
      const headers = (rows[0] ?? []).map((h) => h.trim());
      const kind = checked(z.enum(IMPORT_KINDS).default('contacts'), a.kind, 'kind');
      const custom = importCustomFields(c, kind);
      return {
        headers,
        mapping: suggestMapping(headers, custom, kind),
        rows: Math.max(0, rows.length - 1),
        sample: rows.slice(1, 6),
        customFields: custom,
      };
    },
  },
  importContacts: {
    permission: 'write',
    run: (c, a) => importContacts(c, checked(csvInput, a.csv, 'file'), as(obj(a, 'options'))),
  },
  importCompanies: {
    permission: 'write',
    run: (c, a) => importCompanies(c, checked(csvInput, a.csv, 'file'), as(obj(a, 'options'))),
  },
  importDeals: {
    permission: 'write',
    run: (c, a) => importDeals(c, checked(csvInput, a.csv, 'file'), as(obj(a, 'options'))),
  },

  // ---- Search everything ----
  search: {
    permission: 'read',
    reads: true,
    run: (c, a) => searchRecords(c, typeof a.text === 'string' ? a.text : ''),
  },

  // ---- Duplicates ----
  duplicates: {
    permission: 'read',
    reads: true,
    run: (c) =>
      findDuplicateContacts(c)
        .slice(0, 100)
        .map((g) => ({ ...g, contacts: g.contactIds.map((id) => getContact(c, id)) })),
  },
  mergeContacts: {
    permission: 'write',
    run: (c, a) => mergeContacts(c, str(a, 'primaryId'), str(a, 'duplicateId')),
  },
  companyDuplicates: {
    permission: 'read',
    reads: true,
    run: (c) =>
      findDuplicateCompanies(c)
        .slice(0, 100)
        .map((g) => ({ ...g, companies: g.companyIds.map((id) => getCompany(c, id)) })),
  },
  /** Merging moves everything and archives a company, so only owners and admins may. */
  mergeCompanies: {
    permission: 'delete',
    run: (c, a) => mergeCompanies(c, str(a, 'primaryId'), str(a, 'duplicateId')),
  },
  mergeHistory: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactMergeHistory(c, str(a, 'contactId')),
  },

  // ---- Custom fields ----
  customFields: {
    permission: 'read',
    reads: true,
    run: (c, a) => listCustomFields(c, checked(objectType, a.objectType, 'record type')),
  },
  defineCustomField: {
    permission: 'configure',
    run: (c, a) => defineCustomField(c, as(obj(a, 'field'))),
  },

  // ---- Consent ----
  consent: { permission: 'read', reads: true, run: (c, a) => consentFor(c, str(a, 'contactId')) },
  subscribe: {
    permission: 'write',
    run: (c, a) => {
      const id = str(a, 'contactId');
      subscribe(c, id, as(obj(a, 'subscription')));
      return consentFor(c, id);
    },
  },
  unsubscribe: {
    permission: 'write',
    run: (c, a) => {
      const id = str(a, 'contactId');
      unsubscribe(c, id, checked(channel, a.channel, 'channel'), 'Marked by staff in SAM');
      return consentFor(c, id);
    },
  },
  unsuppress: {
    permission: 'configure',
    run: (c, a) => {
      const id = str(a, 'contactId');
      const ch = checked(channel, a.channel, 'channel');
      const contact = getContact(c, id);
      if (ch === 'email') allowEmailAgain(c, contact);
      else if (contact.phone !== null) unsuppress(c, ch, contact.phone);
      return consentFor(c, id);
    },
  },

  // ---- Small edits ----
  // ---- Projects ----
  projects: { permission: 'read', reads: true, run: (c, a) => listProjects(c, as(a)) },
  project: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const project = getProject(c, str(a, 'id'));
      return { project, tasks: projectTasks(c, project.id) };
    },
  },
  createProject: { permission: 'write', run: (c, a) => createProject(c, as(obj(a, 'project'))) },
  projectFromDeal: { permission: 'write', run: (c, a) => projectFromDeal(c, str(a, 'dealId')) },
  updateProject: {
    permission: 'write',
    run: (c, a) => updateProject(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteProject: {
    permission: 'delete',
    run: (c, a) => {
      deleteProject(c, str(a, 'id'));
    },
  },
  updateTask: {
    permission: 'write',
    run: (c, a) => updateTask(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteTask: {
    permission: 'write',
    run: (c, a) => {
      deleteTask(c, str(a, 'id'));
    },
  },
  updateNote: {
    permission: 'write',
    run: (c, a) => updateNote(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteNote: {
    permission: 'write',
    run: (c, a) => {
      deleteNote(c, str(a, 'id'));
    },
  },
  archiveDeal: {
    permission: 'write',
    run: (c, a) => setDealArchived(c, str(a, 'id'), bool(a, 'archived')),
  },
  createPipeline: {
    permission: 'configure',
    run: (c, a) => createPipeline(c, as(obj(a, 'pipeline'))),
  },
};
