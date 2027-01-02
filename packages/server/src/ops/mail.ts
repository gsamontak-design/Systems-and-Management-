import {
  addMailNote,
  assignMail,
  can,
  discardHeldMail,
  getMail,
  listHeldMail,
  listMail,
  listUsers,
  markMail,
  neverSaveList,
  noteSent,
  replyToMail,
  saveHeldMail,
  saveNeverSaveList,
  senderFor,
  setMailStatus,
  ticketFromMail,
  updateMailbox,
  getSettings,
} from '@sam/core';
import { as, bool, obj, optStr, str, type Operation } from '../opkit.js';
import { emailTransport } from './marketing.js';

/** The team inbox, email sent in to be logged, and what each mailbox is for. */
export const mailOps: Record<string, Operation> = {
  inbox: { permission: 'read', reads: true, run: (c, a) => listMail(c, as(obj(a, 'filter'))) },
  mailConversation: { permission: 'read', reads: true, run: (c, a) => getMail(c, str(a, 'id')) },
  replyToMail: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const sent = await replyToMail(c, emailTransport(options), str(a, 'id'), as(obj(a, 'reply')));
      noteSent(c, 'mail', str(a, 'id'), str(obj(a, 'reply'), 'body'));
      return sent;
    },
  },
  addMailNote: { permission: 'write', run: (c, a) => addMailNote(c, str(a, 'id'), str(a, 'text')) },
  setMailOwner: {
    permission: 'write',
    run: (c, a) => assignMail(c, str(a, 'id'), optStr(a, 'userId') ?? null),
  },
  setMailStatus: {
    permission: 'write',
    run: (c, a) => setMailStatus(c, str(a, 'id'), as(a.status)),
  },
  markMail: { permission: 'write', run: (c, a) => markMail(c, str(a, 'id'), bool(a, 'read')) },
  ticketFromMail: {
    permission: 'write',
    run: (c, a) => ticketFromMail(c, str(a, 'id'), as(obj(a, 'ticket'))),
  },

  // ---- Email sent in to be logged, waiting for a look ----
  heldMail: { permission: 'read', reads: true, run: (c) => listHeldMail(c) },
  saveHeldMail: {
    permission: 'write',
    run: (c, a) => saveHeldMail(c, str(a, 'id'), str(a, 'email')),
  },
  discardHeldMail: {
    permission: 'write',
    run: (c, a) => {
      discardHeldMail(c, str(a, 'id'));
    },
  },

  // ---- The mailboxes ----
  updateMailbox: {
    permission: 'configure',
    run: (c, a) => updateMailbox(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  neverSaveMail: { permission: 'configure', reads: true, run: (c) => neverSaveList(c) },
  saveNeverSaveMail: {
    permission: 'configure',
    run: (c, a) => saveNeverSaveList(c, a.addresses),
  },
  /** In whose name someone may start a sequence, and the address it would come from. */
  mailSenders: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => {
      const settings = getSettings(c);
      if (settings === null) return [];
      return listUsers(c)
        .filter((u) => u.disabledAt === null && (u.id === user.id || can(user, 'configure')))
        .map((u) => ({
          id: u.id,
          name: u.name,
          address: senderFor(c, settings, { userId: u.id, inTheirName: true }).from.address,
        }));
    },
  },
};
