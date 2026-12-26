import {
  aiFacts,
  aiStopped,
  aiVisitReport,
  closeAiDoor,
  decideAssistantAsk,
  doorAddresses,
  getAiDoor,
  getRelayConnection,
  getSettings,
  listAssistantAsks,
  listBookingPages,
  listProducts,
  publishAiDoor,
  readLikeAnAssistant,
  SamError,
  saveAiDoor,
  type Ctx,
} from '@sam/core';
import { bool, optNum, optStr, str, type Operation } from '../opkit.js';

/** Tells the relay now; says what went wrong instead of failing, since the choice is saved. */
async function tellRelay(c: Ctx, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    await publishAiDoor(c, fetchImpl, { now: true });
    return null;
  } catch (error) {
    return error instanceof SamError ? error.message : 'The online relay could not be reached.';
  }
}

/** The front door for customers' AI assistants: its rules, what they ask for, and who came. */
export const aiDoorOps: Record<string, Operation> = {
  aiDoor: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      door: getAiDoor(c),
      relay: getRelayConnection(c) !== null,
      aiStopped: aiStopped(c) !== null,
      addresses: doorAddresses(c),
      facts: getSettings(c) === null ? null : aiFacts(c),
      products: listProducts(c).map((p) => ({ id: p.id, name: p.name })),
      bookingPages: listBookingPages(c).filter((p) => p.active).length,
    }),
  },
  /** Opening it lets others in from outside, so only the owner may. */
  saveAiDoor: {
    permission: 'manage_team',
    run: async (c, a, { options }) => {
      const door = a.door as Record<string, unknown> | undefined;
      if (door?.on === true && getRelayConnection(c) === null) {
        throw new SamError(
          'CONFLICT',
          'Connect the online relay first: assistants come in through it',
        );
      }
      if (
        door?.on === true &&
        door.lookup === true &&
        options.connections?.status(c).mailbox.connected !== true
      ) {
        throw new SamError(
          'CONFLICT',
          'Connect your email first: customers prove who they are with a code by email',
        );
      }
      const saved = saveAiDoor(c, a.door);
      return { door: saved, problem: await tellRelay(c, options.fetch ?? globalThis.fetch) };
    },
  },
  closeAiDoor: {
    permission: 'configure',
    run: async (c, _a, { options }) => {
      const door = closeAiDoor(c);
      return { door, problem: await tellRelay(c, options.fetch ?? globalThis.fetch) };
    },
  },
  aiReading: {
    permission: 'read',
    reads: true,
    run: (c, _a, { options }) => readLikeAnAssistant(c, options.fetch ?? globalThis.fetch),
  },
  assistantAsks: { permission: 'read', reads: true, run: (c) => listAssistantAsks(c) },
  decideAssistantAsk: {
    permission: 'write',
    run: (c, a) =>
      decideAssistantAsk(c, str(a, 'id'), {
        approve: bool(a, 'approve'),
        message: optStr(a, 'message'),
      }),
  },
  aiVisitReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => aiVisitReport(c, optNum(a, 'days')),
  },
};
