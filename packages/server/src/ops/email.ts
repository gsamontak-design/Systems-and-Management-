import {
  addContactEmail,
  addTemplateFile,
  checkAddress,
  checkAddresses,
  checkSender,
  contactEmails,
  correctAddress,
  getSignature,
  labelContactEmail,
  removeContactEmail,
  removeTemplateFile,
  saveSignature,
  setMainEmail,
  setMarketingEmail,
  templateFiles,
} from '@sam/core';
import { as, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

/** A person's addresses, files on emails, signatures, and checks on addresses and the sender. */
export const emailOps: Record<string, Operation> = {
  // ---- A person's email addresses ----
  contactEmails: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactEmails(c, str(a, 'contactId')),
  },
  addContactEmail: {
    permission: 'write',
    run: (c, a) => addContactEmail(c, str(a, 'contactId'), as(obj(a, 'address'))),
  },
  setMainEmail: {
    permission: 'write',
    run: (c, a) => setMainEmail(c, str(a, 'contactId'), str(a, 'email')),
  },
  setMarketingEmail: {
    permission: 'write',
    run: (c, a) => setMarketingEmail(c, str(a, 'contactId'), str(a, 'email')),
  },
  labelContactEmail: {
    permission: 'write',
    run: (c, a) => labelContactEmail(c, str(a, 'contactId'), str(a, 'email'), as(a.label)),
  },
  removeContactEmail: {
    permission: 'write',
    run: (c, a) => removeContactEmail(c, str(a, 'contactId'), str(a, 'email')),
  },

  // ---- Checking addresses before sending (looks at DNS only, never emails anyone) ----
  checkAddress: {
    permission: 'write',
    reads: true,
    run: (_c, a, { options }) => checkAddress(str(a, 'email'), options.dns),
  },
  checkAddresses: {
    permission: 'write',
    reads: true,
    run: (c, a, { options }) => {
      const segmentId = optStr(a, 'segmentId');
      return checkAddresses(c, segmentId === undefined ? {} : { segmentId }, options.dns);
    },
  },
  correctAddress: { permission: 'write', run: (c, a) => correctAddress(c, a) },

  // ---- Files that go with a saved email ----
  templateFiles: {
    permission: 'read',
    reads: true,
    run: (c, a) => templateFiles(c, str(a, 'templateId')),
  },
  addTemplateFile: {
    permission: 'write',
    run: (c, a, { options }) =>
      addTemplateFile(c, workspaceOf(options, 'Files can only be added'), a),
  },
  removeTemplateFile: {
    permission: 'write',
    run: (c, a, { options }) =>
      removeTemplateFile(c, workspaceOf(options, 'Files can only be removed'), str(a, 'id')),
  },

  // ---- Your own signature ----
  signature: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => ({ text: getSignature(c, user.id) }),
  },
  saveSignature: {
    permission: 'write',
    run: (c, a, { user }) => ({ text: saveSignature(c, user.id, a.text) }),
  },

  // ---- Is email from us trusted? ----
  checkSender: {
    permission: 'configure',
    reads: true,
    run: (c, a, { options }) => {
      const selector = optStr(a, 'selector');
      return checkSender(
        c,
        selector === undefined ? {} : { selector },
        options.connections?.mailServer(c),
        options.dns,
      );
    },
  },
};
