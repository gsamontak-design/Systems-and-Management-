import { SamError } from '../errors.js';
import type { ChatModel } from './model.js';
import { currentWork } from './receiptLog.js';

/**
 * One Mac runs one AI, and it answers one at a time. This is the line in front of it: customers
 * who wait on a screen go first, then the team, then background work, and night work last.
 * Night work also steps aside in the middle of an answer as soon as anybody else needs the AI.
 */
export interface LineState {
  /** How many answers come before this person's; null when they are not in the line. */
  ahead: number | null;
  /** How long that takes, as answers went lately. */
  seconds: number | null;
}
export interface AiLine {
  state: (who: string) => LineState;
  /** Ends night work that is being answered now. */
  stepAside: () => void;
}

const CUSTOMERS = new Set(['answers', 'texts', 'calls', 'relay']);
const NIGHT = new Set(['night', 'rehearsal']);
const rank = (job: string | undefined, who: string | null): 0 | 1 | 2 | 3 =>
  job === undefined || who !== null || job === 'reach'
    ? 1
    : CUSTOMERS.has(job)
      ? 0
      : NIGHT.has(job)
        ? 3
        : 2;

interface Place {
  rank: 0 | 1 | 2 | 3;
  who: string | null;
  stop: AbortController;
  go: () => void;
}

const steppedAside = () => new SamError('CONFLICT', 'The AI was needed for somebody else');

export function withLine(model: ChatModel, clock = () => performance.now()): ChatModel & AiLine {
  const line: Place[] = [];
  let now: Place | null = null;
  const took: number[] = [];
  const next = () => {
    if (now !== null) return;
    now = line.shift() ?? null;
    now?.go();
  };
  const stepAside = () => {
    if (now?.rank === 3) now.stop.abort();
  };
  return {
    name: model.name,
    stepAside,
    state: (who) => {
      const at = line.findIndex((p) => p.who === who);
      if (at === -1) return { ahead: null, seconds: null };
      const each = took.length === 0 ? null : took.reduce((a, b) => a + b, 0) / took.length;
      return {
        ahead: at + 1,
        seconds: each === null ? null : Math.round(((at + 1) * each) / 1000),
      };
    },
    chat: async (messages, options) => {
      const work = currentWork();
      const who = work?.who ?? null;
      const place: Place = {
        rank: rank(work?.job, who),
        who,
        stop: new AbortController(),
        go: () => undefined,
      };
      const signal = options?.signal;
      await new Promise<void>((resolve, reject) => {
        place.go = resolve;
        const at = line.findIndex((p) => p.rank > place.rank);
        line.splice(at === -1 ? line.length : at, 0, place);
        signal?.addEventListener(
          'abort',
          () => {
            const i = line.indexOf(place);
            if (i === -1) return;
            line.splice(i, 1);
            reject(new SamError('CONFLICT', 'Stopped while waiting for the AI'));
          },
          { once: true },
        );
        if (place.rank < 3) stepAside();
        next();
      });
      const start = clock();
      const stopped = () => place.stop.signal.aborted;
      try {
        if (stopped()) throw steppedAside();
        const answer = await model.chat(messages, {
          ...options,
          signal:
            signal === undefined ? place.stop.signal : AbortSignal.any([signal, place.stop.signal]),
        });
        if (stopped()) throw steppedAside();
        if (place.rank < 3) took.push(clock() - start);
        if (took.length > 20) took.shift();
        return answer;
      } catch (error) {
        throw stopped() ? steppedAside() : error;
      } finally {
        now = null;
        next();
      }
    },
  };
}
