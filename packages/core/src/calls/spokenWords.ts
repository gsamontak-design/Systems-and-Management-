import { rm, writeFile } from 'node:fs/promises';
import type { Workspace } from '../config/workspace.js';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import type { Listener } from './listen.js';

/** About two minutes of speech; anything longer is a note, which has its own page. */
const MAX_BYTES = 700 * 1024;
const MAX_WORDS = 4000;

/**
 * What someone said into the microphone, as text for the message box. The sound is written
 * down on this Mac and thrown away at once. It is only ever text the person sees first:
 * nothing is asked or changed because of it until they press Send, and Do it.
 */
export async function wordsFromSpeech(
  ctx: Ctx,
  workspace: Workspace,
  listener: Listener,
  sound: string,
): Promise<{ text: string }> {
  const bytes = Buffer.from(sound, 'base64');
  if (bytes.length === 0) throw new SamError('VALIDATION', 'Nothing was recorded');
  if (bytes.length > MAX_BYTES) {
    throw new SamError('VALIDATION', 'That was too long. Speak for two minutes at most.');
  }
  const { ready, problem, best, languages } = await listener.status();
  if (!ready) throw new SamError('CONFLICT', problem ?? 'This Mac can’t write down speech');
  const here = languages.filter((l) => l.installed).map((l) => l.id);
  const language = best !== null && here.includes(best) ? best : (here[0] ?? best ?? 'en_US');
  const path = workspace.path('files', `.speech-${ctx.newId()}.m4a`);
  try {
    await writeFile(path, bytes, { mode: 0o600 });
    return { text: (await listener.write(path, language)).trim().slice(0, MAX_WORDS) };
  } finally {
    await rm(path, { force: true });
  }
}
