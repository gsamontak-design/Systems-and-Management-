import {
  addProspects,
  companiesOnWebsite,
  companyFacts,
  companyWatch,
  dropCompanyFact,
  findBusiness,
  lookUpCompany,
  prospectToSam,
  readProspect,
  removeProspect,
  saveGoodCustomer,
  saveHouseKey,
  saveMapSearch,
  searchBusinesses,
  sendFirstMessage,
  takeCompanyFacts,
  updateProspect,
  watchCompany,
} from '@sam/core';
import { num, optStr, str, type Operation } from '../opkit.js';
import { emailTransport } from './marketing.js';

const network = (options: { fetch?: typeof fetch }) =>
  options.fetch === undefined ? {} : { fetch: options.fetch };

/** Facts about companies from open sources, watching them, finding new ones, and who visited. */
export const companyOps: Record<string, Operation> = {
  companyFacts: { permission: 'read', reads: true, run: (c, a) => companyFacts(c, str(a, 'id')) },
  lookUpCompany: {
    permission: 'write',
    run: (c, a, { options }) => lookUpCompany(c, a, network(options)),
  },
  takeCompanyFacts: { permission: 'write', run: (c, a) => takeCompanyFacts(c, a) },
  dropCompanyFact: {
    permission: 'write',
    run: (c, a) => {
      dropCompanyFact(c, str(a, 'id'));
    },
  },
  /** The business's own free key for the UK register; an empty one forgets it. */
  saveHouseKey: { permission: 'configure', run: (c, a) => saveHouseKey(c, a.key ?? '') },
  /** Another server for searching the open map; an empty address goes back to the free one. */
  saveMapSearch: { permission: 'configure', run: (c, a) => saveMapSearch(c, a.url ?? '') },
  companyWatch: { permission: 'read', reads: true, run: (c, a) => companyWatch(c, str(a, 'id')) },
  watchCompany: { permission: 'write', run: (c, a) => watchCompany(c, a) },
  companiesOnWebsite: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const companyId = optStr(a, 'companyId');
      return companiesOnWebsite(c, {
        ...(a.days === undefined ? {} : { days: num(a, 'days') }),
        ...(companyId === undefined ? {} : { companyId }),
      });
    },
  },
  findBusiness: { permission: 'read', reads: true, run: (c) => findBusiness(c) },
  saveGoodCustomer: {
    permission: 'write',
    run: (c, a) => {
      saveGoodCustomer(c, a.text);
    },
  },
  searchBusinesses: {
    permission: 'write',
    run: (c, a, { options }) => searchBusinesses(c, a, network(options)),
  },
  addProspects: { permission: 'write', run: (c, a) => addProspects(c, a) },
  updateProspect: { permission: 'write', run: (c, a) => updateProspect(c, a) },
  removeProspect: {
    permission: 'write',
    run: (c, a) => {
      removeProspect(c, str(a, 'id'));
    },
  },
  readProspect: {
    permission: 'write',
    run: (c, a, { options }) =>
      readProspect(c, options.model ?? null, str(a, 'id'), network(options)),
  },
  prospectToSam: { permission: 'write', run: (c, a) => prospectToSam(c, str(a, 'id')) },
  /** One message to one company, after a person read it and said where the company is. */
  sendFirstMessage: {
    permission: 'write',
    run: (c, a, { options, user }) =>
      sendFirstMessage(c, emailTransport(options), a, {
        signatureOf: user.id,
        sendAs: { userId: user.id },
        workspace: options.workspace,
      }),
  },
};
