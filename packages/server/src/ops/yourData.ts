import {
  clientLetter,
  clientLetterPdf,
  clientLetterVersions,
  handover,
  handoverPdf,
  letterNote,
  listCustomFields,
  makeOpenCopy,
  openCopyState,
  openFields,
  portalAbout,
  portalAboutSettings,
  relayCan,
  SamError,
  savePortalAbout,
  shareHandover,
  publishFileLinks,
  getRelayConnection,
  type User,
} from '@sam/core';
import { bool, Download, goLive, obj, optNum, str, workspaceOf, type Operation } from '../opkit.js';
import { pushNow } from '../portalPush.js';

const onlyOwner = (user: User) => {
  if (user.role !== 'owner') throw new SamError('FORBIDDEN', 'Only the owner can see this');
};
const NO_FILES = 'This can only be made';

/** What clients, a buyer and somebody without SAM get to read about this business. */
export const yourDataOps: Record<string, Operation> = {
  /** The page for clients on how this business uses AI. */
  clientLetter: {
    permission: 'configure',
    reads: true,
    run: (c) => {
      const letter = clientLetter(c);
      return { ...letter, note: letterNote(c, letter), versions: clientLetterVersions(c) };
    },
  },
  clientLetterPdf: {
    permission: 'configure',
    run: (c, a) => {
      const { name, bytes } = clientLetterPdf(c, optNum(a, 'version'));
      return new Download(name, bytes);
    },
  },

  /** "What we know about you" in the portal, and which of the business's own fields are in it. */
  portalAbout: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { user }) => ({
      settings: portalAboutSettings(c),
      fields: listCustomFields(c, 'contact').map(({ key, label }) => ({ key, label })),
      owner: user.role === 'owner',
      relayOld: getRelayConnection(c) !== null && !relayCan(c, 'about'),
    }),
  },
  /** One customer's page as it would be, before anybody outside sees one. */
  portalAboutOf: {
    permission: 'configure',
    reads: true,
    run: (c, a) =>
      portalAbout(c, str(a, 'contactId'), {
        ...portalAboutSettings(c),
        ...(a.fields === undefined ? {} : { fields: a.fields as string[] }),
      }),
  },
  savePortalAbout: {
    permission: 'configure',
    run: async (c, a, { user, options }) => {
      const settings = savePortalAbout(c, user, obj(a, 'settings'));
      return { settings, ...(await pushNow(c, options)) };
    },
  },
  /** For the team, on a customer's page: what this customer can read. Null while it is off. */
  portalOpenFields: {
    permission: 'read',
    reads: true,
    run: (c) => (portalAboutSettings(c).on ? openFields(c) : null),
  },

  /** The yearly copy that opens without SAM. */
  openCopy: { permission: 'manage_team', reads: true, run: (c) => openCopyState(c) },
  makeOpenCopy: {
    permission: 'manage_team',
    run: (c, a, { user, options }) => {
      onlyOwner(user);
      return makeOpenCopy(c, workspaceOf(options, NO_FILES), str(a, 'folder'));
    },
  },

  /** The file for somebody who may buy the business. */
  handover: {
    permission: 'manage_team',
    reads: true,
    run: (c, a, { user }) => {
      onlyOwner(user);
      return handover(c, { names: a.names === true });
    },
  },
  handoverPdf: {
    permission: 'manage_team',
    reads: true,
    run: (c, a, { user }) => {
      onlyOwner(user);
      return new Download('about-the-business.pdf', handoverPdf(c, { names: bool(a, 'names') }));
    },
  },
  shareHandover: {
    permission: 'manage_team',
    run: async (c, a, { user, options }) => {
      const workspace = workspaceOf(options, NO_FILES);
      const link = shareHandover(c, workspace, user, obj(a, 'share'));
      return { link, live: await goLive(c, (x) => publishFileLinks(x, workspace)) };
    },
  },
};
