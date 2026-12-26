import {
  allowOwnSignIn,
  calendarAsks,
  calendarChoices,
  calendarState,
  canRemoveCloudLink,
  cloudDrives,
  cloudFilesForTeam,
  companyGroups,
  compareWithGroup,
  copyCloudFile,
  decideCalendarAsk,
  disconnectCalendar,
  linkCloudFile,
  listCloudLinks,
  listOwnAccounts,
  ownSignIns,
  removeCloudLink,
  removeZoom,
  saveCalendar,
  saveZoom,
  searchCloudFiles,
  setCalendarDetails,
  setCloudFilesForTeam,
  syncOutside,
  takeZoomAttendance,
  videoChoices,
  zoomStatus,
  disconnectOwnAccount,
  ownApps,
  ownFlowStatus,
  removeOwnApp,
  saveOwnApp,
  startOwnFlow,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

export const net = (options: AppOptions) =>
  options.fetch === undefined ? {} : { fetch: options.fetch };

/** The business's own Google and Microsoft apps and accounts. */
export const ownAccountOps: Record<string, Operation> = {
  ownApps: { permission: 'configure', reads: true, run: (c) => ownApps(c) },
  saveOwnApp: {
    permission: 'configure',
    run: (c, a) => saveOwnApp(c, a.provider, obj(a, 'app')),
  },
  removeOwnApp: { permission: 'configure', run: (c, a) => removeOwnApp(c, a.provider) },
  startOwnAccount: {
    permission: 'configure',
    run: (c, a, { origin }) => {
      const accountId = optStr(a, 'accountId');
      return startOwnFlow(c, {
        provider: a.provider,
        uses: a.uses ?? [],
        origin: origin ?? 'http://127.0.0.1',
        ...(accountId === undefined ? {} : { accountId }),
      });
    },
  },
  ownAccountProgress: {
    permission: 'configure',
    reads: true,
    run: (c, a) => ownFlowStatus(c, str(a, 'ticket')),
  },
  disconnectOwnAccount: {
    permission: 'configure',
    run: (c, a, { options }) => disconnectOwnAccount(c, str(a, 'id'), net(options)),
  },

  // ---- The calendar SAM writes to, and Zoom ----
  calendarConnection: {
    permission: 'configure',
    reads: true,
    run: (c) => ({
      ...calendarState(c),
      accounts: listOwnAccounts(c, 'calendar'),
      zoom: zoomStatus(c).connected,
    }),
  },
  calendarChoices: {
    permission: 'configure',
    reads: true,
    run: (c, a, { options }) => calendarChoices(c, a.sign, net(options)),
  },
  saveCalendar: {
    permission: 'configure',
    run: (c, a, { options }) =>
      saveCalendar(c, a.sign, { calendarId: a.calendarId, details: a.details }, net(options)),
  },
  setCalendarDetails: { permission: 'configure', run: (c, a) => setCalendarDetails(c, a.details) },
  checkCalendarNow: {
    permission: 'configure',
    run: async (c, _a, { options }) => {
      await syncOutside(c, net(options));
      return calendarState(c);
    },
  },
  disconnectCalendar: { permission: 'configure', run: (c) => disconnectCalendar(c) },
  calendarAsks: { permission: 'read', reads: true, run: (c) => calendarAsks(c) },
  decideCalendarAsk: {
    permission: 'write',
    run: (c, a) => {
      decideCalendarAsk(c, str(a, 'id'), bool(a, 'accept'));
    },
  },
  videoChoices: { permission: 'read', reads: true, run: (c) => videoChoices(c) },
  saveZoom: {
    permission: 'configure',
    run: (c, a, { options }) => saveZoom(c, obj(a, 'keys'), net(options)),
  },
  removeZoom: { permission: 'configure', run: (c) => removeZoom(c) },
  takeZoomAttendance: {
    permission: 'write',
    run: (c, a, { options }) => takeZoomAttendance(c, str(a, 'id'), net(options)),
  },

  // ---- Files in Google Drive and OneDrive ----
  cloudDrives: {
    permission: 'write',
    reads: true,
    run: (c, _a, { user }) => cloudDrives(c, user),
  },
  cloudFilesForTeam: { permission: 'configure', reads: true, run: (c) => cloudFilesForTeam(c) },
  setCloudFilesForTeam: {
    permission: 'configure',
    run: (c, a) => setCloudFilesForTeam(c, bool(a, 'on')),
  },
  searchCloudFiles: {
    permission: 'write',
    reads: true,
    run: (c, a, { user, options }) =>
      searchCloudFiles(
        c,
        user,
        { accountId: str(a, 'accountId'), words: str(a, 'words') },
        net(options),
      ),
  },
  cloudLinks: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) =>
      listCloudLinks(c, as(str(a, 'recordType')), str(a, 'recordId')).map((l) => ({
        ...l,
        canRemove: canRemoveCloudLink(l, user),
      })),
  },
  linkCloudFile: {
    permission: 'write',
    run: (c, a, { user, options }) => linkCloudFile(c, user, as(a), net(options)),
  },
  copyCloudFile: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      copyCloudFile(c, workspaceOf(options, 'Files can only be added'), user, as(a), net(options)),
  },
  removeCloudLink: {
    permission: 'write',
    run: (c, a, { user }) => {
      removeCloudLink(c, str(a, 'id'), user);
    },
  },

  // ---- Signing in to SAM with them, and the members of a group ----
  ownSignIns: { permission: 'manage_team', reads: true, run: (c) => ownSignIns(c) },
  allowOwnSignIn: {
    permission: 'manage_team',
    run: (c, a) => allowOwnSignIn(c, str(a, 'userId'), as(str(a, 'provider')), bool(a, 'on')),
  },
  groupAccounts: {
    permission: 'manage_team',
    reads: true,
    run: (c) => listOwnAccounts(c, 'team'),
  },
  companyGroups: {
    permission: 'manage_team',
    reads: true,
    run: (c, a, { options }) => companyGroups(c, str(a, 'accountId'), net(options)),
  },
  compareWithGroup: {
    permission: 'manage_team',
    reads: true,
    run: (c, a, { options }) =>
      compareWithGroup(c, str(a, 'accountId'), str(a, 'groupId'), net(options)),
  },
};
