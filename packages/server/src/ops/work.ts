import {
  activityGoals,
  addReportSchedule,
  competitorNames,
  competitorReport,
  customerValue,
  dealsWithoutNextStep,
  deleteActivityGoal,
  deleteProjectTemplate,
  deleteReportSchedule,
  getOwnFields,
  getReport,
  getSettings,
  getTaskTypes,
  leaderboard,
  listProjectTemplates,
  listReportSchedules,
  projectFromTemplate,
  reportCsv,
  reportPdf,
  runReport,
  saveActivityGoal,
  saveOwnFields,
  saveProjectTemplate,
  saveTaskTypes,
  setAway,
  addDayOff,
  getPhoto,
  getWorkWeek,
  listDaysOff,
  removeDayOff,
  setPhoto,
  setWorkWeek,
  setLanguage,
  setTimeZone,
  templateFromProject,
} from '@sam/core';
import { z } from 'zod';
import { as, checked, Download, obj, optStr, str, type Operation } from '../opkit.js';

const customer = z.enum(['contact', 'company']);

/** Team work (task types, templates, time away, time zones) and the extra reports. */
export const workOps: Record<string, Operation> = {
  // ---- Tasks and projects ----
  taskTypes: { permission: 'read', reads: true, run: (c) => getTaskTypes(c) },
  saveTaskTypes: { permission: 'configure', run: (c, a) => saveTaskTypes(c, a.types) },
  projectTemplates: { permission: 'read', reads: true, run: (c) => listProjectTemplates(c) },
  saveProjectTemplate: {
    permission: 'write',
    run: (c, a) => saveProjectTemplate(c, as(obj(a, 'template')), optStr(a, 'id')),
  },
  deleteProjectTemplate: {
    permission: 'delete',
    run: (c, a) => {
      deleteProjectTemplate(c, str(a, 'id'));
    },
  },
  templateFromProject: {
    permission: 'write',
    run: (c, a) => templateFromProject(c, str(a, 'projectId'), str(a, 'name')),
  },
  projectFromTemplate: {
    permission: 'write',
    run: (c, a) => projectFromTemplate(c, str(a, 'templateId'), as(obj(a, 'project'))),
  },

  // ---- People: everyone sets their own; core asks for a team manager for anyone else ----
  setAway: {
    permission: 'read',
    run: (c, a) => setAway(c, str(a, 'userId'), a.away == null ? null : as(obj(a, 'away'))),
  },
  workHours: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const userId = str(a, 'userId');
      return {
        week: getWorkWeek(c, userId),
        daysOff: listDaysOff(c, userId),
        photo: getPhoto(c, userId),
      };
    },
  },
  setWorkWeek: { permission: 'read', run: (c, a) => setWorkWeek(c, str(a, 'userId'), a.week) },
  addDayOff: {
    permission: 'read',
    run: (c, a) => addDayOff(c, str(a, 'userId'), as(obj(a, 'days'))),
  },
  removeDayOff: {
    permission: 'read',
    run: (c, a) => {
      removeDayOff(c, str(a, 'id'));
    },
  },
  setPhoto: {
    permission: 'read',
    run: (c, a) => {
      setPhoto(c, str(a, 'userId'), optStr(a, 'photo') ?? null);
    },
  },
  setLanguage: {
    permission: 'read',
    run: (c, a) => setLanguage(c, str(a, 'userId'), optStr(a, 'language') ?? null),
  },
  setTimeZone: {
    permission: 'read',
    run: (c, a) => setTimeZone(c, str(a, 'userId'), optStr(a, 'timezone') ?? null),
  },

  // ---- Own fields on tickets, quotes and invoices ----
  ownFields: {
    permission: 'read',
    reads: true,
    run: (c, a) => getOwnFields(c, as(a.type), str(a, 'id')),
  },
  saveOwnFields: {
    permission: 'write',
    run: (c, a) => saveOwnFields(c, as(a.type), str(a, 'id'), obj(a, 'custom')),
  },

  // ---- Sales ----
  dealsWithoutNextStep: { permission: 'read', reads: true, run: (c) => dealsWithoutNextStep(c) },
  competitorNames: { permission: 'read', reads: true, run: (c) => competitorNames(c) },
  competitorReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => competitorReport(c, as(obj(a, 'period'))),
  },
  activityGoals: {
    permission: 'read',
    reads: true,
    run: (c, a) => activityGoals(c, optStr(a, 'month')),
  },
  saveActivityGoal: {
    permission: 'configure',
    run: (c, a) => {
      saveActivityGoal(c, as(obj(a, 'goal')));
    },
  },
  deleteActivityGoal: {
    permission: 'configure',
    run: (c, a) => {
      deleteActivityGoal(c, str(a, 'id'));
    },
  },
  leaderboard: {
    permission: 'read',
    reads: true,
    run: (c, a) => leaderboard(c, optStr(a, 'month')),
  },
  customerValue: {
    permission: 'read',
    reads: true,
    run: (c, a) => customerValue(c, checked(customer, a.type, 'kind of customer'), str(a, 'id')),
  },

  // ---- Reports as files and by email ----
  exportReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const id = optStr(a, 'id');
      const saved = id === undefined ? null : getReport(c, id);
      const report = runReport(c, saved?.definition ?? as(obj(a, 'definition')), saved?.name);
      const file =
        checked(z.enum(['csv', 'pdf']), a.format, 'kind of file') === 'csv'
          ? reportCsv(report)
          : reportPdf(report, getSettings(c)?.businessName ?? '');
      return new Download(file.name, file.bytes);
    },
  },
  reportSchedules: { permission: 'read', reads: true, run: (c) => listReportSchedules(c) },
  addReportSchedule: {
    permission: 'configure',
    run: (c, a) => addReportSchedule(c, as(obj(a, 'schedule'))),
  },
  deleteReportSchedule: {
    permission: 'configure',
    run: (c, a) => {
      deleteReportSchedule(c, str(a, 'id'));
    },
  },
};
