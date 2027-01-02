import {
  aiCallToken,
  dialNumber,
  phoneTurn,
  safeEqual,
  SamError,
  waitWords,
  type CallStep,
  type ChatModel,
  type Ctx,
} from '@sam/core';
import type { Answer, PassedOn } from './outsideAi.js';

/** Twilio hangs on for ten seconds; the way here and back takes up to four of them. */
const SOON_MS = 4_000;
/** A caller who hung up while the AI was thinking never fetches the answer. */
const FORGET_MS = 90_000;

/**
 * Answers Twilio, which asks what the AI says to a caller. While the AI still thinks it gets
 * "wait", says so to the caller and asks again; the same answer is then given.
 */
export function createCallAnswers(
  ctx: Ctx,
  model: () => ChatModel | null,
  soonMs = SOON_MS,
): (ask: Pick<PassedOn, 'path' | 'body'>) => Promise<Answer> {
  const thinking = new Map<string, Promise<CallStep>>();
  return async ({ path, body }) => {
    if (!safeEqual(path, `/call/${aiCallToken(ctx)}`)) {
      throw new SamError('NOT_FOUND', 'Not found');
    }
    const said = new URLSearchParams(body);
    const sid = said.get('call') ?? '';
    if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new SamError('VALIDATION', 'Needs a call');
    let turn = thinking.get(sid);
    if (turn === undefined) {
      turn = phoneTurn(ctx, model(), {
        sid,
        number: dialNumber(said.get('from') ?? '', null),
        said: said.get('said') ?? '',
        key: said.get('key') ?? '',
      });
      thinking.set(sid, turn);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, soonMs, null);
    });
    let step: CallStep | null;
    try {
      step = await Promise.race([turn, late]);
    } catch (error) {
      thinking.delete(sid);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (step === null) {
      const mine = turn;
      void mine
        .catch(() => undefined)
        .then(() => {
          setTimeout(() => {
            if (thinking.get(sid) === mine) thinking.delete(sid);
          }, FORGET_MS).unref();
        });
    } else thinking.delete(sid);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(step ?? { next: 'wait', say: waitWords(ctx) }),
    };
  };
}
