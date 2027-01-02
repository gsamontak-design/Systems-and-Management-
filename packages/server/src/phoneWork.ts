import {
  aiCallsToRead,
  aiStopped,
  checkIncoming,
  findSpokenMessages,
  followCalls,
  isSamError,
  messagesToTasks,
  readCallNote,
  settleCalls,
  soundsToWrite,
  textBack,
  writeDownCall,
  type ActionRegistry,
  type ChatModel,
  type Ctx,
  type Listener,
  type SmsTransport,
  type Workspace,
} from '@sam/core';
import { phoneLine } from './ops/phone.js';

const LOOK_FOR_MISSED_MS = 60_000;
const LONGEST_WAIT_MS = 3_600_000;

/** What SAM does by itself for calls: following them, missed calls, and writing recordings down. */
export function createPhoneWork(
  ctx: Ctx,
  o: {
    fetch: typeof fetch | undefined;
    listener: Listener | undefined;
    workspace: Workspace | undefined;
    model: () => ChatModel | null;
    registry: ActionRegistry;
    sms: SmsTransport;
    /** The computer's own clock, for how often Twilio is asked (tests swap it). */
    clock?: () => number;
  },
): { calls: () => Promise<void>; voicemails: () => Promise<void> } {
  const clock = o.clock ?? Date.now;
  let missedAt = 0;
  let wait = 0;
  let quietUntil = 0;
  /** Recordings this Mac could not write down; a person can still try, and so does the next start. */
  const gaveUp = new Set<string>();

  return {
    calls: async () => {
      const line = phoneLine(ctx, o.fetch);
      if (line === null) return;
      // Someone is on the phone: this is asked every time, whatever went wrong elsewhere.
      await followCalls(ctx, line);
      if (clock() < quietUntil) return;
      try {
        await settleCalls(ctx, line, o.workspace);
        await findSpokenMessages(ctx, line);
        if (clock() >= missedAt) {
          await checkIncoming(ctx, line, o.workspace);
          await textBack(ctx, o.sms);
          missedAt = clock() + LOOK_FOR_MISSED_MS;
        }
        wait = 0;
      } catch (error) {
        wait = Math.min(Math.max(wait * 2, 30_000), LONGEST_WAIT_MS);
        quietUntil = clock() + wait;
        throw error;
      }
    },
    voicemails: async () => {
      const id = soundsToWrite(ctx).find((n) => !gaveUp.has(n));
      if (id !== undefined && o.listener !== undefined && o.workspace !== undefined) {
        const model = o.model();
        try {
          await writeDownCall(ctx, o.workspace, o.listener, id);
          if (model !== null && aiStopped(ctx) === null) {
            await readCallNote(ctx, { model, registry: o.registry }, id);
          }
        } catch (error) {
          gaveUp.add(id);
          if (!isSamError(error)) throw error;
        }
      }
      // Calls the AI took are words already; they only need summing up.
      const talk = aiCallsToRead(ctx).find((n) => !gaveUp.has(n));
      const reader = talk === undefined || aiStopped(ctx) !== null ? null : o.model();
      if (talk !== undefined && reader !== null) {
        gaveUp.add(talk); // Once is enough, also when the AI finds nothing to say.
        await readCallNote(ctx, { model: reader, registry: o.registry }, talk).catch(
          (error: unknown) => {
            if (!isSamError(error)) throw error;
          },
        );
      }
      messagesToTasks(ctx);
    },
  };
}
