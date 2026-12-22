import { z } from 'zod';
import {
  can,
  cancelSignature,
  checkSignature,
  commissionCsv,
  commissionReport,
  commissionViewers,
  CONTRACT_FIELDS,
  createWrittenContract,
  deleteClause,
  deleteCommissionRule,
  deleteContractTemplate,
  deleteWrittenContract,
  findSigned,
  getRelayConnection,
  getWrittenContract,
  listClauses,
  listCommissionRules,
  listContractTemplates,
  listRoles,
  listSignatures,
  listUsers,
  listWrittenContracts,
  publishSignatures,
  quoteFromWords,
  quoteTexts,
  requestSignature,
  SamError,
  saveClause,
  saveCommissionRule,
  saveContractTemplate,
  setCommissionViewers,
  signatureFile,
  updateWrittenContract,
  writtenContractPdf,
  type CommissionReport,
  type Ctx,
  type SignatureOwner,
  type User,
} from '@sam/core';
import {
  as,
  checked,
  Download,
  goLive,
  modelOf,
  obj,
  optStr,
  str,
  type Args,
  type Operation,
} from '../opkit.js';
import { mailbox } from './money.js';

const ownerOf = (a: Args): SignatureOwner =>
  a.quoteId === undefined
    ? { writtenContractId: str(a, 'writtenContractId') }
    : { quoteId: str(a, 'quoteId') };

/**
 * A contract can fill in the deal's amount. Someone it is hidden from can't send such a
 * contract or open what was sent, which would show it. (On their own screens it stays blank.)
 */
function amountsStayHidden(c: Ctx, user: User, contractId: string | null): void {
  if (contractId === null || !user.hiddenFields.includes('deal.amount')) return;
  const { title, sections } = getWrittenContract(c, contractId);
  if (/\{\{\s*deal\.amount\b/.test(JSON.stringify([title, sections]))) {
    throw new SamError('FORBIDDEN', 'This contract shows a deal amount, which is hidden from you');
  }
}

const monthsInput = z.object({ from: z.string(), to: z.string() }).strict();

const seesAll = (whole: Ctx, user: User) =>
  can(user, 'configure') || commissionViewers(whole).includes(user.id);

/**
 * Everyone's commission for those allowed, else only the person's own. It is worked out on all
 * records (a shared deal or a monthly tier counts in full); what they may not see has no name.
 */
function commissionFor(
  c: Ctx,
  whole: Ctx,
  user: User,
  range: z.output<typeof monthsInput>,
): CommissionReport {
  if (user.hiddenFields.includes('deal.amount')) {
    throw new SamError('FORBIDDEN', 'Commission shows deal amounts, which are hidden from you');
  }
  const report = commissionReport(whole, range, seesAll(whole, user) ? undefined : user.id);
  const shown = (table: 'deals' | 'invoices', id: string | null) =>
    id === null || c.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;
  return {
    ...report,
    lines: report.lines.map((l) =>
      shown('deals', l.dealId) && shown('invoices', l.invoiceId)
        ? l
        : { ...l, dealId: null, invoiceId: null, label: 'A shared sale' },
    ),
  };
}

/** Contracts to sign, signing online, quotes from a call or email, and commission. */
export const signingOps: Record<string, Operation> = {
  // ---- Contracts, their templates and clauses ----
  contractTexts: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      clauses: listClauses(c),
      templates: listContractTemplates(c),
      fields: CONTRACT_FIELDS,
    }),
  },
  saveClause: {
    permission: 'write',
    run: (c, a) => saveClause(c, as(obj(a, 'clause')), optStr(a, 'id')),
  },
  deleteClause: {
    permission: 'write',
    run: (c, a) => {
      deleteClause(c, str(a, 'id'));
    },
  },
  saveContractTemplate: {
    permission: 'write',
    run: (c, a) => saveContractTemplate(c, as(obj(a, 'template')), optStr(a, 'id')),
  },
  deleteContractTemplate: {
    permission: 'write',
    run: (c, a) => {
      deleteContractTemplate(c, str(a, 'id'));
    },
  },
  writtenContracts: { permission: 'read', reads: true, run: (c, a) => listWrittenContracts(c, a) },
  writtenContract: {
    permission: 'read',
    reads: true,
    run: (c, a) => getWrittenContract(c, str(a, 'id')),
  },
  createWrittenContract: {
    permission: 'write',
    run: (c, a) => ({ id: createWrittenContract(c, obj(a, 'contract')).id }),
  },
  updateWrittenContract: {
    permission: 'write',
    run: (c, a) => ({ id: updateWrittenContract(c, str(a, 'id'), obj(a, 'patch')).id }),
  },
  deleteWrittenContract: {
    permission: 'write',
    run: (c, a) => {
      deleteWrittenContract(c, str(a, 'id'));
    },
  },
  writtenContractPdf: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const file = writtenContractPdf(c, str(a, 'id'));
      return new Download(file.name, file.bytes);
    },
  },

  // ---- Signing online ----
  signatures: {
    permission: 'read',
    reads: true,
    run: (c, a, { whole }) => ({
      requests: listSignatures(c, ownerOf(a)),
      /** The customer signs on the relay's page, so without one it can't be sent. */
      ready: getRelayConnection(whole ?? c) !== null,
    }),
  },
  sendToSign: {
    permission: 'write',
    run: (c, a, { user, options }) => {
      const of = ownerOf(a);
      amountsStayHidden(c, user, 'writtenContractId' in of ? of.writtenContractId : null);
      return requestSignature(c, mailbox(options), of, options.fetch ?? globalThis.fetch);
    },
  },
  cancelSignature: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const r = cancelSignature(c, str(a, 'id'));
      await goLive(c, (x) => publishSignatures(x, options.fetch ?? globalThis.fetch));
      return r;
    },
  },
  signatureFile: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => {
      const what = checked(z.enum(['document', 'certificate']), a.what, 'file');
      const contractId = c.db
        .prepare('SELECT written_contract_id FROM signature_requests WHERE id = ?')
        .pluck()
        .get(str(a, 'id')) as string | null | undefined;
      if (what === 'document') amountsStayHidden(c, user, contractId ?? null);
      const file = signatureFile(c, str(a, 'id'), what);
      return new Download(file.name, file.bytes);
    },
  },
  checkSignature: {
    permission: 'read',
    reads: true,
    run: (c, a) => checkSignature(c, str(a, 'id')),
  },
  /** The browser works out the file's fingerprint; the file itself is not sent. */
  findSigned: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const request = findSigned(c, str(a, 'fingerprint'));
      return request === null ? null : { request, check: checkSignature(c, request.id) };
    },
  },

  // ---- A quote from a call note or an email ----
  quoteTexts: {
    permission: 'read',
    reads: true,
    run: (c, a) => quoteTexts(c, str(a, 'contactId')),
  },
  quoteFromWords: {
    permission: 'write',
    reads: true,
    run: (c, a, { options }) => quoteFromWords(c, modelOf(options), str(a, 'text')),
  },

  // ---- Commission ----
  commission: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, whole }) => ({
      report: commissionFor(c, whole ?? c, user, checked(monthsInput, a, 'months')),
      everyone: seesAll(whole ?? c, user),
    }),
  },
  commissionCsv: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, whole }) => {
      const range = checked(monthsInput, a, 'months');
      const csv = commissionCsv(commissionFor(c, whole ?? c, user, range));
      return new Download(
        `commission ${range.from} to ${range.to}.csv`,
        Buffer.from(`\ufeff${csv}`, 'utf8'),
      );
    },
  },
  commissionSetup: {
    permission: 'configure',
    reads: true,
    run: (c) => ({
      rules: listCommissionRules(c),
      viewers: commissionViewers(c),
      people: listUsers(c).map((u) => ({ id: u.id, name: u.name })),
      roles: listRoles(c).map((r) => ({ id: r.id, name: r.name })),
    }),
  },
  saveCommissionRule: {
    permission: 'configure',
    run: (c, a) => saveCommissionRule(c, as(obj(a, 'rule')), optStr(a, 'id')),
  },
  deleteCommissionRule: {
    permission: 'configure',
    run: (c, a) => {
      deleteCommissionRule(c, str(a, 'id'));
    },
  },
  setCommissionViewers: {
    permission: 'configure',
    run: (c, a) => setCommissionViewers(c, as(a.userIds)),
  },
};
