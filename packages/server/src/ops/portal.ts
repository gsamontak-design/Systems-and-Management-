import {
  createPlanLink,
  deletePlanStep,
  getDealPlan,
  openReceipt,
  portalUploads,
  readReceipt,
  savePlanStep,
  saveReceipt,
  setPlanSharing,
  sharedFileIds,
  sharePortalFile,
  stopPlanLink,
  tickPlanStep,
  type Ctx,
  type DealPlan,
} from '@sam/core';
import { as, bool, Download, obj, optNum, str, workspaceOf } from '../opkit.js';
import type { AppOptions } from '../api.js';
import type { Operation } from '../opkit.js';
import { readersOf } from '../readers.js';
import { pushNow } from '../portalPush.js';

type Push = Awaited<ReturnType<typeof pushNow>>;

/**
 * What customers and buyers see and do online: files in the portal and plans shared with a
 * buyer. And expenses read from a photo or PDF of the receipt.
 */
export const portalOps: Record<string, Operation> = {
  // ---- Files in the portal ----
  /** Which of these files their customer can download now. */
  portalShares: {
    permission: 'read',
    reads: true,
    run: (c, a) => sharedFileIds(c, as(a.fileIds)),
  },
  portalUploads: {
    permission: 'read',
    reads: true,
    run: (c, a) => portalUploads(c, str(a, 'contactId')),
  },
  sharePortalFile: {
    permission: 'write',
    run: async (c, a, { user, options }) => {
      const done = sharePortalFile(c, str(a, 'fileId'), bool(a, 'shared'), user.id);
      return { ...done, ...(await pushNow(c, options)) };
    },
  },

  // ---- Plans shared with a buyer ----
  dealPlan: { permission: 'read', reads: true, run: (c, a) => getDealPlan(c, str(a, 'dealId')) },
  savePlanStep: {
    permission: 'write',
    run: (c, a, { options }) =>
      changed(c, options, savePlanStep(c, str(a, 'dealId'), as(obj(a, 'step')))),
  },
  deletePlanStep: {
    permission: 'write',
    run: (c, a, { options }) =>
      changed(c, options, deletePlanStep(c, str(a, 'dealId'), str(a, 'id'))),
  },
  tickPlanStep: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      changed(
        c,
        options,
        tickPlanStep(c, str(a, 'dealId'), str(a, 'id'), bool(a, 'done'), user.name),
      ),
  },
  setPlanSharing: {
    permission: 'write',
    run: (c, a, { options }) =>
      changed(c, options, setPlanSharing(c, str(a, 'dealId'), as(obj(a, 'sharing')))),
  },
  createPlanLink: {
    permission: 'write',
    run: (c, a, { options }) =>
      changed(c, options, createPlanLink(c, str(a, 'dealId'), optNum(a, 'days'))),
  },
  stopPlanLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const plan = stopPlanLink(c, str(a, 'dealId'));
      return { plan, ...(await pushNow(c, options)) };
    },
  },

  // ---- Receipts ----
  /** Reads a photo or PDF on this Mac. Nothing is saved. */
  readReceipt: {
    permission: 'write',
    run: (c, a, { options }) =>
      readReceipt(
        c,
        { name: str(a, 'name'), data: str(a, 'data') },
        readersOf(options),
        options.model ?? null,
      ),
  },
  saveReceipt: {
    permission: 'write',
    run: (c, a, { options }) =>
      saveReceipt(c, workspaceOf(options, 'Receipts can only be saved'), as(obj(a, 'receipt'))),
  },
  /** Sent as a download, never shown in the browser. */
  downloadReceipt: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const workspace = workspaceOf(options, 'Receipts can only be opened');
      const { name, bytes } = openReceipt(c, workspace, str(a, 'expenseId'));
      return new Download(name, bytes);
    },
  },
};

/** After a change to a plan: tells the relay when a buyer can see it. */
async function changed(
  c: Ctx,
  options: AppOptions,
  plan: DealPlan,
): Promise<{ plan: DealPlan } & Push> {
  return plan.inPortal || plan.link !== null
    ? { plan, ...(await pushNow(c, options)) }
    : { plan, live: true, problem: null };
}
