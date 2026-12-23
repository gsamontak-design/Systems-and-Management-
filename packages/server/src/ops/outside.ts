import {
  answerAiRequest,
  closeDoor,
  cutOffAiApp,
  cutOffPhone,
  DOORS,
  endOutsideSession,
  listDoors,
  listOutsideAiApps,
  listOutsideSessions,
  listPhones,
  lookAtAiRequest,
  openDoor,
  pairingState,
  recordPresence,
  SamError,
  startPairing,
  type DoorName,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, Download, obj, str, type Operation } from '../opkit.js';
import type { Outside } from '../outside.js';
import { onlineFeatures, relayProgram } from '../relayCheck.js';

/** The ways into SAM from outside this computer (see core/security/outsideAccess.ts). */
function outsideOf(options: AppOptions): Outside {
  if (options.outside === undefined) {
    throw new SamError('CONFLICT', 'This only works in the SAM app');
  }
  return options.outside;
}

function doorName(value: string): DoorName {
  const door = DOORS.find((d) => d === value);
  if (door === undefined) throw new SamError('VALIDATION', `There is no way in called ${value}`);
  return door;
}

export const outsideOps: Record<string, Operation> = {
  outsideDoors: {
    permission: 'manage_team',
    reads: true,
    run: (c, _a, { options }) => ({
      doors: listDoors(c),
      status: options.outside?.status() ?? null,
    }),
  },
  openOutsideDoor: {
    permission: 'manage_team',
    run: async (c, a, { options }) => {
      const outside = outsideOf(options);
      const door = doorName(str(a, 'door'));
      const opened = openDoor(c, door, as(obj(a, 'settings')));
      try {
        await outside.sync();
      } catch (error) {
        // A door that does not work is not left standing open.
        if (door === 'phones' || door === 'ai') closeDoor(c, door);
        throw error;
      }
      return opened;
    },
  },
  /** Closes one way in, or all of them. This computer stops at once, also without the relay. */
  closeOutsideDoor: {
    permission: 'manage_team',
    run: async (c, a, { options }) => {
      const which = str(a, 'door');
      for (const d of which === 'all' ? DOORS : [doorName(which)]) closeDoor(c, d);
      await options.outside?.sync().catch(() => undefined);
      return listDoors(c);
    },
  },
  /** Your own phones, computers and online AI apps; for the owner, everyone's. */
  outsideMine: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user, options }) => {
      const doors = listDoors(c);
      const open = (d: DoorName) => doors.find((x) => x.door === d)?.open === true;
      const relay = options.outside?.status().relay ?? null;
      return {
        phonesOn: open('phones'),
        aiOn: open('ai'),
        phoneAddress: open('phones') && relay !== null ? `${relay}/phone` : null,
        aiAddress: open('ai') && relay !== null ? `${relay}/connect/mcp` : null,
        phones: listPhones(c, user),
        sessions: listOutsideSessions(c, user),
        aiApps: listOutsideAiApps(c, user),
      };
    },
  },
  endOutsideSession: {
    permission: 'read',
    run: (c, a, { user }) => {
      endOutsideSession(c, user, str(a, 'id'));
    },
  },
  startPhonePairing: {
    permission: 'read',
    run: (c, _a, { user }) => startPairing(c, user),
  },
  phonePairing: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => ({ state: pairingState(c, user, str(a, 'id')) }),
  },
  cutOffPhone: {
    permission: 'read',
    run: (c, a, { user }) => {
      cutOffPhone(c, user, str(a, 'id'));
    },
  },
  outsideAiRequest: {
    permission: 'read',
    reads: true,
    run: (c, a) => lookAtAiRequest(c, str(a, 'code')),
  },
  answerOutsideAi: {
    permission: 'read',
    run: (c, a, { user }) => {
      answerAiRequest(c, user, str(a, 'code'), {
        allow: bool(a, 'allow'),
        changes: a.changes === true,
      });
    },
  },
  cutOffOutsideAi: {
    permission: 'read',
    run: (c, a, { user }) => {
      cutOffAiApp(c, user, str(a, 'id'));
    },
  },
  /** Which online features your relay can do, and which wait for its update. */
  onlineFeatures: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => onlineFeatures(c, options.fetch),
  },
  /** The new relay program as a file. The owner puts it online; SAM never does. */
  relayUpdate: {
    permission: 'manage_team',
    reads: true,
    run: async (_c, _a, { options }) => new Download('sam-relay.js', await relayProgram(options)),
  },
  /** Who else has the same record open now. */
  recordPresence: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, whole }) =>
      recordPresence(c, str(a, 'kind'), str(a, 'id'), user, a.writing === true, whole),
  },
};
