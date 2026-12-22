import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { ChatModel } from './model.js';

/**
 * One stop button for every AI: the one on this computer, AI steps in automations and AI apps
 * outside SAM (MCP). It sits on top of the other AI settings and never touches them, so
 * turning AI back on brings everything back as it was.
 */
const KEY = 'ai_stopped';

export interface AiStop {
  at: string;
  /** Who pressed it, when known. */
  by: string | null;
}

/** When and by whom AI was stopped, or null while it is on. */
export function aiStopped(ctx: Ctx): AiStop | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value) as AiStop);
}

export const AI_STOPPED = 'All AI is switched off. An owner or admin can turn it on in Settings.';

/** Refuses while AI is stopped. Everything an AI does starts with this. */
export function assertAiOn(ctx: Ctx): void {
  if (aiStopped(ctx) !== null) throw new SamError('CONFLICT', AI_STOPPED);
}

/** Stops every AI, or lets them work again. */
export function setAiStopped(ctx: Ctx, stopped: boolean): AiStop | null {
  if ((aiStopped(ctx) !== null) === stopped) return aiStopped(ctx);
  ctx.db.transaction(() => {
    if (stopped) {
      const stop: AiStop = { at: timestamp(ctx), by: ctx.actor?.name ?? null };
      ctx.db
        .prepare('INSERT INTO workspace_meta (key, value) VALUES (?, ?)')
        .run(KEY, JSON.stringify(stop));
    } else {
      ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
    }
    audit(ctx, {
      action: stopped ? 'ai.stopped' : 'ai.started',
      summary: stopped ? 'Switched off all AI' : 'Switched AI back on',
    });
  })();
  return aiStopped(ctx);
}

/** The same model, refusing every question while AI is stopped, whoever asks. */
export function stoppable(ctx: Ctx, model: ChatModel): ChatModel {
  return {
    name: model.name,
    chat: async (...args) => {
      assertAiOn(ctx);
      return model.chat(...args);
    },
  };
}
