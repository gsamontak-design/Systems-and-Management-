import { z } from 'zod';
import {
  addJobPhoto,
  answerCallerCheck,
  askCallerQuestion,
  assertDetailsFilled,
  callerChecks,
  cancelMajorProblem,
  claimMileage,
  correctMileage,
  createFieldJob,
  deleteFieldJob,
  deletePlanRule,
  deleteTicketType,
  dismissTicketHint,
  draftTicketArticle,
  fieldJobFromBooking,
  findTicketGroups,
  finishFieldJob,
  getFieldJob,
  hasMapKey,
  getMileageRate,
  linkTicketGroup,
  listFieldJobs,
  listMajorProblems,
  listPlanRules,
  listTicketTypes,
  planVisitDrives,
  projectTimeline,
  publishStatusPage,
  readTicketMood,
  reopenFieldJob,
  reviewMajorProblem,
  saveMileageRate,
  saveOwnFields,
  savePlanRule,
  saveTicketType,
  sendCallerCode,
  setCallerQuestion,
  setMajorLead,
  setTaskDates,
  setTicketMood,
  setVisitOrder,
  startMajorProblem,
  ticketFields,
  ticketHints,
  ticketMoodOn,
  ticketPresence,
  updateFieldJob,
  deleteVisitChecklist,
  getHourlyRate,
  invoiceFromJob,
  jobOfInvoice,
  listVisitChecklists,
  onMyWay,
  saveVisitChecklist,
  setJobLines,
  tickCheck,
  useChecklist,
  updateMajorProblem,
  visitsKm,
  visitDrives,
  visitTimes,
  saveMapKey,
  type Ctx,
  type User,
} from '@sam/core';
import {
  as,
  bool,
  checked,
  goLive,
  modelOf,
  network,
  num,
  obj,
  optStr,
  smsOf,
  str,
  workspaceOf,
  type Operation,
} from '../opkit.js';

const ids = z.array(z.string().min(1)).min(1).max(200);

/** Before someone marks a ticket solved: what its kind must have is filled in. */
export function checkSolving(c: Ctx, id: string, status: unknown, user: User): void {
  if (status === 'solved' || status === 'closed') assertDetailsFilled(c, id, user.hiddenFields);
}

/** Support: kinds of ticket and plans that adapt, working together, major problems, visits. */
export const supportOps: Record<string, Operation> = {
  // ---- Kinds of ticket and their plans ----
  ticketTypes: { permission: 'read', reads: true, run: (c) => listTicketTypes(c) },
  saveTicketType: {
    permission: 'configure',
    run: (c, a) => saveTicketType(c, as(obj(a, 'type')), optStr(a, 'id')),
  },
  deleteTicketType: {
    permission: 'configure',
    run: (c, a) => {
      deleteTicketType(c, str(a, 'id'));
    },
  },
  planRules: { permission: 'read', reads: true, run: (c) => listPlanRules(c) },
  savePlanRule: {
    permission: 'configure',
    run: (c, a) => savePlanRule(c, as(obj(a, 'rule')), optStr(a, 'id')),
  },
  deletePlanRule: {
    permission: 'configure',
    run: (c, a) => {
      deletePlanRule(c, str(a, 'id'));
    },
  },
  ticketFields: { permission: 'read', reads: true, run: (c, a) => ticketFields(c, str(a, 'id')) },
  /** Under "custom", so fields hidden from someone are taken out of the answer. */
  saveTicketFields: {
    permission: 'write',
    run: (c, a) => ({ custom: saveOwnFields(c, 'ticket', str(a, 'id'), obj(a, 'custom')) }),
  },

  // ---- Working together ----
  /** Changes nothing that is kept, so it is not in the activity log. */
  ticketPresence: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, whole }) =>
      ticketPresence(c, str(a, 'id'), user, a.writing === true, whole),
  },

  // ---- Is it really them ----
  callerChecks: {
    permission: 'read',
    reads: true,
    run: (c, a) => callerChecks(c, str(a, 'contactId')),
  },
  /** The answer comes as "secretAnswer", which the activity log leaves out. */
  setCallerQuestion: {
    permission: 'write',
    run: (c, a) =>
      setCallerQuestion(
        c,
        str(a, 'contactId'),
        a.question === null
          ? null
          : { question: str(a, 'question'), secretAnswer: str(a, 'secretAnswer') },
      ),
  },
  sendCallerCode: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      sendCallerCode(
        c,
        {
          contactId: str(a, 'contactId'),
          ticketId: optStr(a, 'ticketId') ?? null,
          by: user.name,
          method: checked(z.enum(['email', 'text']), a.method, 'way to send it'),
        },
        options.channels ?? {},
      ),
  },
  askCallerQuestion: {
    permission: 'write',
    run: (c, a, { user }) =>
      askCallerQuestion(c, {
        contactId: str(a, 'contactId'),
        ticketId: optStr(a, 'ticketId') ?? null,
        by: user.name,
      }),
  },
  answerCallerCheck: {
    permission: 'write',
    run: (c, a) => answerCallerCheck(c, str(a, 'id'), str(a, 'secretAnswer')),
  },

  // ---- What the AI notices (a person decides) ----
  ticketMoodSetting: { permission: 'read', reads: true, run: (c) => ({ on: ticketMoodOn(c) }) },
  ticketHints: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      ticketHints(
        c,
        a.ids === undefined ? [] : checked(z.array(z.string()).max(500), a.ids, 'tickets'),
      ),
  },
  setTicketMood: {
    permission: 'configure',
    run: (c, a) => ({ on: setTicketMood(c, bool(a, 'on')) }),
  },
  readTicketMood: {
    permission: 'write',
    run: (c, a, { options }) => readTicketMood(c, modelOf(options), str(a, 'id')),
  },
  dismissTicketHint: {
    permission: 'write',
    run: (c, a) => {
      dismissTicketHint(c, str(a, 'id'));
    },
  },
  /** Reads across customers, so it is not for people who see only part of them. */
  findTicketGroups: {
    permission: 'write',
    run: (c, _a, { options }) => findTicketGroups(c, modelOf(options)),
  },
  linkTicketGroup: {
    permission: 'write',
    run: (c, a) => linkTicketGroup(c, str(a, 'mainId'), checked(ids, a.ticketIds, 'tickets')),
  },
  draftTicketArticle: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => draftTicketArticle(c, modelOf(options), str(a, 'id')),
  },

  // ---- Major problems ----
  majorProblems: { permission: 'read', reads: true, run: (c) => listMajorProblems(c) },
  startMajorProblem: {
    permission: 'write',
    run: (c, a, { user }) => startMajorProblem(c, str(a, 'id'), str(a, 'leadId'), user.name),
  },
  setMajorLead: {
    permission: 'write',
    run: (c, a, { user }) => setMajorLead(c, str(a, 'id'), str(a, 'leadId'), user.name),
  },
  updateMajorProblem: {
    permission: 'write',
    run: async (c, a, { user }) => {
      const update = obj(a, 'update');
      const problem = updateMajorProblem(c, str(a, 'id'), as(update), user.name);
      return {
        problem,
        live: update.onStatusPage === true ? await goLive(c, (x) => publishStatusPage(x)) : null,
      };
    },
  },
  reviewMajorProblem: {
    permission: 'write',
    run: (c, a, { user }) => reviewMajorProblem(c, str(a, 'id'), as(obj(a, 'review')), user.name),
  },
  cancelMajorProblem: {
    permission: 'write',
    run: (c, a) => {
      cancelMajorProblem(c, str(a, 'id'));
    },
  },

  // ---- Visits ----
  fieldJobs: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const jobs = listFieldJobs(c, as(a));
      return { jobs, km: visitsKm(jobs) };
    },
  },
  fieldJob: { permission: 'read', reads: true, run: (c, a) => getFieldJob(c, str(a, 'id')) },
  /**
   * Changes answer with the visit's id only: someone may have a visit at a customer whose name
   * and place are hidden from them. With nobody named it is for whoever plans it.
   */
  createFieldJob: {
    permission: 'write',
    run: (c, a, { user }) => ({
      id: createFieldJob(c, as({ userId: user.id, ...obj(a, 'job') })).id,
    }),
  },
  fieldJobFromBooking: {
    permission: 'write',
    run: (c, a) => ({ id: fieldJobFromBooking(c, str(a, 'bookingId')).id }),
  },
  updateFieldJob: {
    permission: 'write',
    run: (c, a) => ({
      id: updateFieldJob(c, str(a, 'id'), as(obj(a, 'patch')), {
        following: a.following === true,
      }).id,
    }),
  },
  // Products and time, the checklist, and what the customer hears.
  setJobLines: {
    permission: 'write',
    run: (c, a) => ({ id: setJobLines(c, str(a, 'id'), a.lines).id }),
  },
  invoiceFromJob: {
    permission: 'write',
    run: (c, a) => ({ id: invoiceFromJob(c, str(a, 'id')).id }),
  },
  jobOfInvoice: {
    permission: 'read',
    reads: true,
    run: (c, a) => jobOfInvoice(c, str(a, 'invoiceId')),
  },
  hourlyLine: {
    permission: 'read',
    reads: true,
    run: (c) => getHourlyRate(c),
  },
  visitChecklists: { permission: 'read', reads: true, run: (c) => listVisitChecklists(c) },
  saveVisitChecklist: {
    permission: 'configure',
    run: (c, a) => saveVisitChecklist(c, as(obj(a, 'checklist')), optStr(a, 'id')),
  },
  deleteVisitChecklist: {
    permission: 'configure',
    run: (c, a) => {
      deleteVisitChecklist(c, str(a, 'id'));
    },
  },
  useChecklist: {
    permission: 'write',
    run: (c, a) => ({ id: useChecklist(c, str(a, 'id'), optStr(a, 'checklistId') ?? null).id }),
  },
  tickCheck: {
    permission: 'write',
    run: (c, a) => ({ id: tickCheck(c, str(a, 'id'), as(obj(a, 'check'))).id }),
  },
  onMyWay: {
    permission: 'write',
    run: async (c, a, { options }) => ({
      id: (await onMyWay(c, smsOf(options), str(a, 'id'), num(a, 'minutes'))).id,
    }),
  },
  deleteFieldJob: {
    permission: 'delete',
    run: (c, a) => {
      deleteFieldJob(c, str(a, 'id'));
    },
  },
  setVisitOrder: {
    permission: 'write',
    run: (c, a) => {
      setVisitOrder(c, checked(ids, a.ids, 'visits'));
    },
  },
  planVisitOrder: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const wanted = checked(ids, a.ids, 'visits');
      const jobs = wanted.map((id) => getFieldJob(c, id)).filter((j) => j.status !== 'cancelled');
      const r = await planVisitDrives(c, wanted, jobs, network(options));
      return { km: r.km, kmBefore: r.kmBefore, withoutPlace: r.withoutPlace };
    },
  },
  // Driving times, with the owner's own key for a map service.
  mapKey: { permission: 'read', reads: true, run: (c) => ({ hasKey: hasMapKey(c) }) },
  saveMapKey: { permission: 'configure', run: (c, a) => saveMapKey(c, a.key ?? '') },
  visitDrives: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) =>
      visitDrives(
        c,
        {
          day: str(a, 'day'),
          ...(a.userId === undefined ? {} : { userId: optStr(a, 'userId') ?? null }),
        },
        network(options),
      ),
  },
  visitTimes: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => visitTimes(c, as(a), network(options)),
  },
  addJobPhoto: {
    permission: 'write',
    run: (c, a, { options }) => {
      const workspace = workspaceOf(options, 'Photos can only be added');
      const photo = { name: str(a, 'name'), data: str(a, 'data') };
      return { id: addJobPhoto(c, workspace, str(a, 'id'), photo).id };
    },
  },
  finishFieldJob: {
    permission: 'write',
    run: (c, a) => ({ id: finishFieldJob(c, str(a, 'id'), as(obj(a, 'finish'))).id }),
  },
  reopenFieldJob: {
    permission: 'write',
    run: (c, a) => ({ id: reopenFieldJob(c, str(a, 'id')).id }),
  },

  // ---- Mileage ----
  mileageRate: { permission: 'read', reads: true, run: (c) => ({ rate: getMileageRate(c) }) },
  saveMileageRate: {
    permission: 'configure',
    run: (c, a) => saveMileageRate(c, as(obj(a, 'rate'))),
  },
  claimMileage: {
    permission: 'write',
    run: (c, a, { user }) => claimMileage(c, as(obj(a, 'journey')), user.name),
  },
  correctMileage: {
    permission: 'write',
    run: (c, a) => correctMileage(c, str(a, 'id'), num(a, 'distance')),
  },

  // ---- Timeline of projects ----
  projectTimeline: {
    permission: 'read',
    reads: true,
    run: (c, a) => projectTimeline(c, optStr(a, 'projectId')),
  },
  setTaskDates: {
    permission: 'write',
    run: (c, a) => {
      setTaskDates(c, str(a, 'id'), as(obj(a, 'dates')));
    },
  },
};
