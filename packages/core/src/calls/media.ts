import { execFile } from 'node:child_process';
import { SamError } from '../errors.js';
import type { RunHelper } from './listen.js';

/**
 * What the Mac itself can tell about a sound or video file: how long it is, what is on a few
 * stills, and the sound of a video. AVFoundation and Vision, in the Mac's own script runner;
 * nothing is installed and nothing leaves this computer.
 */
export interface Still {
  /** Seconds from the start. */
  at: number;
  /** Words on the picture. */
  words: string[];
  /** What the Mac thinks is on it, such as "document" or "people". */
  things: string[];
}
export interface MediaReader {
  look: (
    path: string,
    signal?: AbortSignal,
  ) => Promise<{ seconds: number; sound: boolean; stills: Still[] }>;
  /** Writes the sound of the video at `path` to `out` (M4A). */
  soundOf: (path: string, out: string, signal?: AbortSignal) => Promise<void>;
}

/** Longer ones are refused, so no stills are made of them. */
export const MAX_LISTEN_SECONDS = 60 * 60;
const STILLS = 6;

// The classes are asked for by name: some macOS versions don't show them to scripts otherwise.
const LOOK = `ObjC.import('AVFoundation'); ObjC.import('CoreMedia'); ObjC.import('Vision');
function seen(image) {
  const handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(image, $({}));
  const words = $.VNRecognizeTextRequest.alloc.init;
  const things = $.VNClassifyImageRequest.alloc.init;
  words.recognitionLevel = 0;
  if (!handler.performRequestsError($([words, things]), $())) return { words: [], things: [] };
  const out = { words: [], things: [] };
  for (let i = 0; i < Number(words.results.count); i++)
    out.words.push(words.results.objectAtIndex(i).topCandidates(1).objectAtIndex(0).string.js);
  for (let i = 0; i < Number(things.results.count); i++) {
    const t = things.results.objectAtIndex(i);
    if (t.confidence >= 0.5) out.things.push(t.identifier.js.replace(/_/g, ' '));
  }
  return out;
}
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const asset = $.NSClassFromString('AVURLAsset').URLAssetWithURLOptions(url, $({}));
  const seconds = $.CMTimeGetSeconds(asset.duration);
  const has = (kind) => Number(asset.tracksWithMediaType(kind).count) > 0;
  const sound = has('soun');
  const n = has('vide') && seconds <= ${String(MAX_LISTEN_SECONDS)} ? ${String(STILLS)} : 0;
  const maker = $.NSClassFromString('AVAssetImageGenerator').assetImageGeneratorWithAsset(asset);
  maker.appliesPreferredTrackTransform = true;
  const stills = [];
  for (let i = 0; i < n; i++) {
    const at = (seconds * (i + 0.5)) / n;
    const image = maker.copyCGImageAtTimeActualTimeError($.CMTimeMakeWithSeconds(at, 600), $(), $());
    if (image) stills.push({ at, ...seen(image) });
  }
  return '<answer>' + JSON.stringify({ seconds, sound, stills }) + '</answer>';
}`;

const bad = () =>
  new SamError('CONFLICT', 'This Mac can’t read that file. Try an M4A, MP3, WAV, MP4 or MOV file.');

/* v8 ignore start -- starts the Mac's own programs; tests give their own */
const runTool: RunHelper = (path, args, signal) =>
  new Promise((resolve, reject) => {
    execFile(path, args, { timeout: 10 * 60_000, signal }, (error, stdout) => {
      if (error === null) resolve(stdout);
      else reject(new Error(error.message));
    });
  });
/* v8 ignore stop */

export function macMedia(run: RunHelper = runTool): MediaReader {
  return {
    look: async (path, signal) => {
      try {
        const out = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOOK, path], signal);
        const got = JSON.parse(/<answer>(.*)<\/answer>/s.exec(out)?.[1] ?? '') as {
          seconds: number | null;
          sound: boolean;
          stills: Still[];
        };
        if (got.seconds === null || got.seconds <= 0) throw bad();
        return { ...got, seconds: got.seconds };
      } catch {
        throw bad();
      }
    },
    soundOf: async (path, out, signal) => {
      try {
        await run(
          '/usr/bin/avconvert',
          ['--source', path, '--preset', 'PresetAppleM4A', '--output', out, '--replace'],
          signal,
        );
      } catch {
        throw bad();
      }
    },
  };
}
