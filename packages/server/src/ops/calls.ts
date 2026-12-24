import {
  addCallNote,
  addOwnField,
  dealProgressRules,
  deleteCallNote,
  deleteCallSound,
  deleteFileListen,
  findFixes,
  getCallNote,
  getFile,
  getFileListen,
  isSamError,
  keepCurrentSettings,
  listCallNotes,
  listSuggestions,
  NO_LISTENER,
  readCallNote,
  readCallSound,
  SamError,
  saveDealProgressRule,
  saveKeepCurrent,
  sumUpFile,
  updateCallNote,
  writeDownCall,
  writeDownFile,
  type Listener,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, Download, modelOf, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

/**
 * Notes from calls, meetings and visits, and what SAM proposes because of them and of emails:
 * details that keep up to date, fixes for the records, and deals that move forward.
 */
const what = 'Recordings can only be added';

export function listenerOf(options: AppOptions): Listener {
  if (options.listener !== undefined) return options.listener;
  const problem =
    options.practiceOf === undefined
      ? NO_LISTENER.problem
      : 'The practice copy doesn’t write down recordings. Type what was said instead.';
  const refuse = () => Promise.reject(new SamError('CONFLICT', problem ?? ''));
  return {
    status: () => Promise.resolve({ ...NO_LISTENER, problem }),
    write: refuse,
    install: refuse,
  };
}

interface Going {
  step: 'writing' | 'reading' | null;
  problem: string | null;
}
/**
 * What is going on with a note now, for the screen that waits for it. Kept while SAM is open:
 * after a restart the note still has its recording or text, and a button to go on.
 */
const going = new Map<string, Going>();

const view = (c: Parameters<typeof getCallNote>[0], id: string) => ({
  note: getCallNote(c, id),
  ...(going.get(id) ?? { step: null, problem: null }),
  suggestions: listSuggestions(c, { noteId: id }).items,
});

interface Listening extends Going {
  stop: AbortController;
  /** How many tasks wait for a yes because of it. */
  proposed: number;
}
/** The same for sound and video files on a record. */
const listening = new Map<string, Listening>();

const fileView = (c: Parameters<typeof getFile>[0], id: string) => {
  getFile(c, id);
  const now = listening.get(id);
  return {
    listen: getFileListen(c, id),
    step: now?.step ?? null,
    problem: now?.problem ?? null,
    proposed: now?.proposed ?? 0,
  };
};

export const callOps: Record<string, Operation> = {
  speechStatus: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { options }) => listenerOf(options).status(),
  },
  /** Has macOS download a language from Apple; only when someone presses the button for it. */
  getSpeechLanguage: {
    permission: 'configure',
    run: async (_c, a, { options }) => {
      const listener = listenerOf(options);
      await listener.install(str(a, 'language'));
      return listener.status();
    },
  },
  callNotes: {
    permission: 'read',
    reads: true,
    run: (c, a) => listCallNotes(c, as(obj(a, 'about'))),
  },
  callNote: { permission: 'read', reads: true, run: (c, a) => view(c, str(a, 'id')) },
  addCallNote: {
    permission: 'write',
    run: (c, a, { options }) => addCallNote(c, options.workspace, as(obj(a, 'note'))),
  },
  updateCallNote: {
    permission: 'write',
    run: (c, a) => updateCallNote(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteCallNote: {
    permission: 'write',
    run: (c, a, { options }) => {
      deleteCallNote(c, options.workspace, str(a, 'id'));
    },
  },
  callSound: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const { name, bytes } = readCallSound(c, workspaceOf(options, what), str(a, 'id'));
      return new Download(name, bytes);
    },
  },
  deleteCallSound: {
    permission: 'write',
    run: (c, a, { options }) => deleteCallSound(c, workspaceOf(options, what), str(a, 'id')),
  },
  /**
   * Writes the recording down when there is no text yet, then has the local AI read it. Both
   * can take minutes, so this answers at once and the screen looks at callNote.
   */
  readCallNote: {
    permission: 'write',
    run: (c, a, { options, registry, user }) => {
      const id = str(a, 'id');
      const language = optStr(a, 'language');
      const note = getCallNote(c, id);
      if (going.get(id)?.step != null) return view(c, id);
      const listener = listenerOf(options);
      const set = (step: Going['step'], problem: string | null = null) => {
        going.set(id, { step, problem });
      };
      const write = note.transcript === null;
      set(write ? 'writing' : 'reading');
      void (async () => {
        try {
          if (write) await writeDownCall(c, workspaceOf(options, what), listener, id, language);
          set('reading');
          await readCallNote(c, { model: modelOf(options), registry, user }, id);
          set(null);
        } catch (error) {
          set(null, isSamError(error) ? error.message : 'Something went wrong. Try again.');
          if (!isSamError(error)) process.stderr.write(`Call notes: ${String(error)}\n`);
        }
      })();
      return view(c, id);
    },
  },

  /** What was said in a sound or video file, or what is going on with it now. */
  fileListen: { permission: 'read', reads: true, run: (c, a) => fileView(c, str(a, 'id')) },
  /** Writes the file down when there is no text yet, then has the local AI sum it up. */
  listenToFile: {
    permission: 'write',
    run: (c, a, { options, registry, user }) => {
      const id = str(a, 'id');
      const language = optStr(a, 'language');
      const { listen, step } = fileView(c, id);
      if (step !== null || (listen !== null && listen.summary !== null)) return fileView(c, id);
      if ([...listening.values()].some((l) => l.step !== null)) {
        throw new SamError(
          'CONFLICT',
          'SAM is listening to another file. Try again when it is done.',
        );
      }
      const workspace = workspaceOf(options, 'Files can only be read');
      const listener = listenerOf(options);
      const stop = new AbortController();
      const { signal } = stop;
      const set = (step: Going['step'], problem: string | null = null, proposed = 0) => {
        listening.set(id, { step, problem, stop, proposed });
      };
      set(listen === null ? 'writing' : 'reading');
      void (async () => {
        try {
          if (listen === null) {
            await writeDownFile(c, { workspace, listener }, id, {
              ...(language === undefined ? {} : { language }),
              signal,
            });
          }
          set('reading');
          const model = modelOf(options);
          const { proposed } = await sumUpFile(c, { model, registry, user, signal }, id);
          set(null, null, proposed);
        } catch (error) {
          set(null, isSamError(error) ? error.message : 'Something went wrong. Try again.');
          if (!isSamError(error)) process.stderr.write(`Listening: ${String(error)}\n`);
        }
      })();
      return fileView(c, id);
    },
  },
  stopListening: {
    permission: 'write',
    run: (c, a) => {
      const id = str(a, 'id');
      getFile(c, id);
      listening.get(id)?.stop.abort();
    },
  },
  /** Throws the text away; the file itself stays. */
  deleteFileListen: {
    permission: 'write',
    run: (c, a) => {
      deleteFileListen(c, str(a, 'id'));
    },
  },

  /** What SAM proposed for one record, or because of one kind of thing. */
  suggestions: {
    permission: 'read',
    reads: true,
    run: (c, a) => listSuggestions(c, as(obj(a, 'about'))),
  },
  findFixes: { permission: 'write', run: (c) => findFixes(c) },
  keepCurrent: { permission: 'read', reads: true, run: (c) => keepCurrentSettings(c) },
  saveKeepCurrent: { permission: 'configure', run: (c, a) => saveKeepCurrent(c, as(a)) },
  addKeepField: { permission: 'configure', run: (c, a) => addOwnField(c, a.field) },
  dealProgressRules: { permission: 'read', reads: true, run: (c) => dealProgressRules(c) },
  saveDealProgressRule: {
    permission: 'configure',
    run: (c, a) => saveDealProgressRule(c, as(obj(a, 'rule'))),
  },
};
