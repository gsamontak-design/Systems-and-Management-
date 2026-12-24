import { execFile } from 'node:child_process';
import { SamError } from '../errors.js';
import { macMedia, type MediaReader } from './media.js';

/**
 * Turning a recording into text on this computer. SAM.app carries a small helper (SamSpeech,
 * see packaging/mac/SamSpeech.swift) that uses the speech recognition of macOS 26: nothing is
 * sent anywhere. Where there is no helper, SAM says so and the person types or pastes the text.
 */
export interface SpeechStatus {
  /** Whether recordings can be written down in at least one language now. */
  ready: boolean;
  /** Why not, in plain words. */
  problem: string | null;
  /** Languages as "en_GB"; one that is not on this Mac yet has to be downloaded first. */
  languages: { id: string; installed: boolean }[];
  /** The one that fits this Mac's own language. */
  best: string | null;
}

export interface Listener {
  status: () => Promise<SpeechStatus>;
  /** The words in a sound file. */
  write: (path: string, language: string, signal?: AbortSignal) => Promise<string>;
  /** Has macOS download a language from Apple. Only ever after a person asked for it. */
  install: (language: string) => Promise<void>;
  /** Looks into sound and video files (see media.ts). */
  media?: MediaReader;
}

const TYPE_INSTEAD = 'You can type or paste what was said instead.';
const WHY: Record<string, string> = {
  old_macos: `Writing down recordings needs macOS 26 or newer. ${TYPE_INSTEAD}`,
  unavailable: `This Mac can’t write down recordings. ${TYPE_INSTEAD}`,
  language: `This Mac can’t write down that language. ${TYPE_INSTEAD}`,
  not_installed:
    'That language is not on this Mac yet. Press “Get this language” first, or type what was said.',
  unreadable: `This Mac can’t read that recording. Try an M4A, MP3 or WAV file. ${TYPE_INSTEAD}`,
};
const FAILED = `The recording could not be written down. Try again. ${TYPE_INSTEAD}`;

export const NO_LISTENER: SpeechStatus = {
  ready: false,
  problem: `This copy of SAM can’t write down recordings: that comes with the SAM app for Mac. ${TYPE_INSTEAD}`,
  languages: [],
  best: null,
};

/** Runs a program and gives back what it printed, whether it went well or not. */
export type RunHelper = (path: string, args: string[], signal?: AbortSignal) => Promise<string>;

/* v8 ignore start -- starts the real helper; tests give their own */
const runHelper: RunHelper = (path, args, signal) =>
  new Promise((resolve) => {
    execFile(
      path,
      args,
      { timeout: 60 * 60_000, maxBuffer: 20 * 1024 * 1024, signal },
      (_error, stdout) => {
        resolve(stdout);
      },
    );
  });
/* v8 ignore stop */

/** The helper inside SAM.app. */
export function macListener(helper: string, run: RunHelper = runHelper): Listener {
  const ask = async (args: string[], signal?: AbortSignal): Promise<Record<string, unknown>> => {
    let answer: Record<string, unknown>;
    try {
      answer = JSON.parse(await run(helper, args, signal)) as Record<string, unknown>;
    } catch {
      throw new SamError('CONFLICT', FAILED);
    }
    if (typeof answer.error === 'string') {
      throw new SamError('CONFLICT', WHY[answer.error] ?? FAILED);
    }
    return answer;
  };
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    media: macMedia(),
    status: async () => {
      try {
        const s = await ask(['status']);
        const installed = new Set(list(s.installed));
        return {
          ready: installed.size > 0,
          problem:
            installed.size > 0
              ? null
              : 'No language for writing down recordings is on this Mac yet. Choose one and press “Get this language”.',
          languages: list(s.supported).map((id) => ({ id, installed: installed.has(id) })),
          best: typeof s.best === 'string' ? s.best : null,
        };
      } catch (error) {
        return { ...NO_LISTENER, problem: (error as SamError).message };
      }
    },
    write: async (path, language, signal) => {
      const { text } = await ask(['transcribe', path, language], signal);
      if (typeof text !== 'string' || text.trim() === '') {
        throw new SamError('CONFLICT', `No words were heard in that recording. ${TYPE_INSTEAD}`);
      }
      return text;
    },
    install: async (language) => {
      await ask(['install', language]);
    },
  };
}

/** The spoken language to write down: the one asked for, else what fits this Mac. */
export async function spokenLanguage(listener: Listener, wanted?: string): Promise<string> {
  const { ready, problem, best, languages } = await listener.status();
  if (!ready) throw new SamError('CONFLICT', problem ?? 'This Mac can’t write down speech');
  if (wanted !== undefined) return wanted;
  const here = languages.filter((l) => l.installed).map((l) => l.id);
  return best !== null && here.includes(best) ? best : (here[0] ?? best ?? 'en_US');
}
