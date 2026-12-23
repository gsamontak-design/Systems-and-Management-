import {
  dataLockStatus,
  SamError,
  showRecoveryCode,
  addPasskey,
  aiAppSetup,
  createAiConnection,
  deleteRole,
  hideableFields,
  listAiConnections,
  listPasskeys,
  listRoles,
  removePasskey,
  saveRole,
  secretStatus,
  setUserAccess,
  shellQuote,
  startPasskey,
  stopAiConnection,
} from '@sam/core';
import { diskEncryption } from '../diskEncryption.js';
import { as, obj, optStr, str, type Operation } from '../opkit.js';

/** Keeping the data safe: encrypted keys, the Mac's disk. */
export const safetyOps: Record<string, Operation> = {
  safetyCheck: {
    permission: 'configure',
    reads: true,
    run: async (c, _a, { options }) => ({
      secrets: secretStatus(c),
      file: options.dataKey === undefined ? null : dataLockStatus(c),
      disk:
        options.workspace === undefined || options.fileVault === undefined
          ? null
          : await diskEncryption(options.workspace.root, options.fileVault),
    }),
  },

  /** The one thing that opens the data on another Mac, so it never leaves this computer. */
  showRecoveryCode: {
    permission: 'manage_team',
    run: (c, a, { user, options }) => {
      if (options.dataKey === undefined) {
        throw new SamError('CONFLICT', 'The data file is not locked, so there is no code');
      }
      return { code: showRecoveryCode(c, user, str(a, 'password'), options.dataKey) };
    },
  },

  // ---- Roles, and who sees what ----
  roles: {
    permission: 'manage_team',
    reads: true,
    run: (c) => ({ roles: listRoles(c), fields: hideableFields(c) }),
  },
  saveRole: {
    permission: 'manage_team',
    run: (c, a) => saveRole(c, as(obj(a, 'role')), optStr(a, 'id')),
  },
  deleteRole: {
    permission: 'manage_team',
    run: (c, a) => {
      deleteRole(c, str(a, 'id'));
    },
  },
  setUserAccess: {
    permission: 'manage_team',
    run: (c, a) => setUserAccess(c, str(a, 'id'), as(obj(a, 'access'))),
  },

  // ---- AI apps outside SAM (Claude, Codex): each person connects their own ----
  aiConnections: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => listAiConnections(c, user),
  },
  connectAiApp: {
    permission: 'read',
    run: (c, a, { user, options }) => {
      const { key, connection } = createAiConnection(c, user, str(a, 'name'));
      const where = options.aiApp;
      const setup =
        where === undefined || options.workspace === undefined
          ? null
          : { ...where, workspace: options.workspace.root, key };
      return {
        connection,
        key,
        setup:
          setup === null
            ? null
            : {
                ...aiAppSetup(setup),
                claudeCode: `claude mcp add sam -e SAM_KEY=${key} -- ${[setup.node, setup.script, '--workspace', setup.workspace, '--client', 'Claude Code'].map(shellQuote).join(' ')}`,
              },
      };
    },
  },
  stopAiConnection: {
    permission: 'read',
    run: (c, a, { user }) => stopAiConnection(c, user, str(a, 'id')),
  },

  // ---- Passkeys: people add and remove only their own ----
  passkeys: { permission: 'read', reads: true, run: (c, _a, { user }) => listPasskeys(c, user.id) },
  startPasskey: { permission: 'read', run: (c, _a, { user }) => startPasskey(c, user) },
  addPasskey: {
    permission: 'read',
    run: (c, a, { user, origin }) => addPasskey(c, user, as(obj(a, 'passkey')), origin ?? ''),
  },
  removePasskey: {
    permission: 'read',
    run: (c, a, { user }) => {
      removePasskey(c, user, str(a, 'id'));
    },
  },
};
