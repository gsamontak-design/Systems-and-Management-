import {
  addShift,
  askClockChange,
  askShiftChange,
  cashFlow,
  clockChangesAsked,
  clockedIn,
  copyLastWeek,
  createBill,
  decideClockChange,
  decideShiftRequest,
  defaultCurrency,
  deleteBill,
  firstAnswers,
  getOvertimeRule,
  getWaitingAlert,
  hourCosts,
  jobProfit,
  jobProfits,
  listBills,
  listClock,
  listShiftRequests,
  listShifts,
  moveOnWeek,
  payBill,
  payroll,
  payrollCsv,
  punch,
  quoteReport,
  removeShift,
  saveCashFlow,
  saveOvertimeRule,
  setHourCost,
  setWaitingAlert,
  teamWeek,
  updateBill,
  whoWaits,
} from '@sam/core';
import { as, bool, Download, obj, optNum, optStr, str, type Operation } from '../opkit.js';

/** Running the business: who waits, the team's week and hours, bills, cash and profit. */
export const businessOps: Record<string, Operation> = {
  // ---- Who still waits ----
  whoWaits: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      waiting: whoWaits(c),
      answers: firstAnswers(c),
      alertAfter: getWaitingAlert(c),
    }),
  },
  setWaitingAlert: { permission: 'configure', run: (c, a) => setWaitingAlert(c, a.minutes) },

  // ---- The team's week and shifts ----
  teamWeek: {
    permission: 'read',
    reads: true,
    run: (c, a) => teamWeek(c, optStr(a, 'from'), optNum(a, 'days')),
  },
  moveOnWeek: {
    permission: 'write',
    run: (c, a) => {
      moveOnWeek(c, as(obj(a, 'move')));
    },
  },
  shifts: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({ shifts: listShifts(c, str(a, 'week')), requests: listShiftRequests(c) }),
  },
  addShift: { permission: 'manage_team', run: (c, a) => addShift(c, as(obj(a, 'shift'))) },
  removeShift: {
    permission: 'manage_team',
    run: (c, a) => {
      removeShift(c, str(a, 'id'));
    },
  },
  copyLastWeek: { permission: 'manage_team', run: (c, a) => copyLastWeek(c, str(a, 'week')) },
  askShiftChange: {
    permission: 'write',
    run: (c, a, { user }) => {
      askShiftChange(c, user.id, as(obj(a, 'request')));
    },
  },
  decideShiftRequest: {
    permission: 'manage_team',
    run: (c, a) => {
      decideShiftRequest(c, str(a, 'id'), bool(a, 'yes'));
    },
  },

  // ---- The clock and payroll ----
  myClock: {
    permission: 'write',
    reads: true,
    run: (c, a, { user }) => ({
      now: clockedIn(c, user.id),
      entries: listClock(c, { from: str(a, 'from'), to: str(a, 'to'), userId: user.id }),
    }),
  },
  punch: { permission: 'write', run: (c, a, { user }) => punch(c, user.id, a.what) },
  askClockChange: {
    permission: 'write',
    run: (c, a, { user }) => askClockChange(c, user.id, as(obj(a, 'change'))),
  },
  teamClock: {
    permission: 'manage_team',
    reads: true,
    run: (c, a) => ({
      asked: clockChangesAsked(c),
      rows: payroll(c, str(a, 'from'), str(a, 'to')),
      currency: defaultCurrency(c),
      overtime: getOvertimeRule(c),
    }),
  },
  decideClockChange: {
    permission: 'manage_team',
    run: (c, a) => {
      decideClockChange(c, str(a, 'id'), bool(a, 'yes'));
    },
  },
  saveOvertimeRule: { permission: 'manage_team', run: (c, a) => saveOvertimeRule(c, a.rule) },
  payrollFile: {
    permission: 'manage_team',
    run: (c, a) => {
      const [from, to] = [str(a, 'from'), str(a, 'to')];
      return new Download(
        `payroll-${from}-to-${to}.csv`,
        Buffer.from(payrollCsv(payroll(c, from, to), from, to)),
      );
    },
  },

  // ---- Bills and cash ----
  bills: {
    permission: 'read',
    reads: true,
    run: (c) => ({ open: listBills(c), paid: listBills(c, { paid: true }) }),
  },
  createBill: { permission: 'write', run: (c, a) => createBill(c, as(obj(a, 'bill'))) },
  updateBill: {
    permission: 'write',
    run: (c, a) => updateBill(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  payBill: { permission: 'write', run: (c, a) => payBill(c, str(a, 'id'), optStr(a, 'paidOn')) },
  deleteBill: {
    permission: 'delete',
    run: (c, a) => {
      deleteBill(c, str(a, 'id'));
    },
  },
  cashFlow: { permission: 'configure', reads: true, run: (c) => cashFlow(c) },
  saveCashFlow: { permission: 'configure', run: (c, a) => saveCashFlow(c, as(obj(a, 'setup'))) },

  // ---- Profit and quotes ----
  jobProfits: {
    permission: 'configure',
    reads: true,
    run: (c, a) => ({ jobs: jobProfits(c, a.kind), costs: hourCosts(c) }),
  },
  jobProfit: {
    permission: 'configure',
    reads: true,
    run: (c, a) => jobProfit(c, a.kind, str(a, 'id')),
  },
  setHourCost: {
    permission: 'manage_team',
    run: (c, a) => {
      setHourCost(c, str(a, 'userId'), a.cost);
    },
  },
  quoteReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => quoteReport(c, as(obj(a, 'period'))),
  },
};
