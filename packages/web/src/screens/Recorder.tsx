import { useEffect, useRef, useState } from 'react';
import { ErrorNote } from '../ui.js';

export interface Recording {
  name: string;
  blob: Blob;
}

/** A little under what SAM takes (core's MAX_SOUND_BYTES). */
const MOST = 44 * 1024 * 1024;

/** The only kind browsers make that macOS reads: MP4 with Opus or WebM it does not. */
const AAC = 'audio/mp4;codecs=mp4a.40.2';

const clock = (seconds: number) =>
  `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;

function why(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') {
    return 'The microphone is not allowed. Allow it in System Settings > Privacy & Security > Microphone, or choose a recording or type instead.';
  }
  if (name === 'NotFoundError') return 'No microphone was found. Connect one, or type instead.';
  return 'Recording did not start. Choose a recording or type instead.';
}

/** Records with this computer's microphone, only after a press on Record. */
export function Recorder({
  disabled,
  onDone,
  onActive,
  label = 'Record',
  most,
}: {
  disabled: boolean;
  /** What the button says. */
  label?: string;
  /** Stops by itself after this many seconds. */
  most?: number;
  onDone: (r: Recording) => void;
  onActive: (active: boolean) => void;
}) {
  const recorder = useRef<MediaRecorder | null>(null);
  const live = useRef(true);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const on = seconds !== null;

  useEffect(() => {
    live.current = true;
    return () => {
      // Leaving the page ends the recording and lets go of the microphone.
      live.current = false;
      if (recorder.current?.state === 'recording') recorder.current.stop();
    };
  }, []);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => {
      setSeconds((s) => (s ?? 0) + 1);
    }, 1000);
    const stay = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', stay);
    return () => {
      clearInterval(timer);
      window.removeEventListener('beforeunload', stay);
    };
  }, [on]);

  useEffect(() => {
    if (most === undefined || seconds === null || seconds < most) return;
    if (recorder.current?.state === 'recording') recorder.current.stop();
  }, [seconds, most]);

  const start = async () => {
    setError(null);
    // Older browsers, and pages that are not on this computer, have no microphone at all.
    const devices = (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
    if (devices === undefined || !('MediaRecorder' in window)) {
      setError('This window can’t record. Choose a recording or type instead.');
      return;
    }
    // Before anything is said: a recording the Mac can't read would be lost work.
    if (!MediaRecorder.isTypeSupported(AAC)) {
      setError(
        'This browser records in a form your Mac can’t read. Record in the SAM window, Safari or Chrome, or choose a recording or type instead.',
      );
      return;
    }
    try {
      const stream = await devices.getUserMedia({ audio: true });
      const free = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (!live.current) {
        free();
        return;
      }
      const r = new MediaRecorder(stream, { audioBitsPerSecond: 32_000, mimeType: AAC });
      const parts: Blob[] = [];
      let size = 0;
      r.ondataavailable = (e) => {
        parts.push(e.data);
        size += e.data.size;
        if (size > MOST && r.state === 'recording') r.stop();
      };
      r.onstop = () => {
        free();
        if (!live.current) return;
        setSeconds(null);
        onActive(false);
        onDone({ name: 'recording.m4a', blob: new Blob(parts) });
      };
      recorder.current = r;
      r.start(5000);
      setSeconds(0);
      onActive(true);
    } catch (e) {
      setError(why(e));
    }
  };

  return (
    <>
      <div className="row">
        {on ? (
          <>
            <button type="button" className="primary" onClick={() => recorder.current?.stop()}>
              Stop recording
            </button>
            <span role="timer" aria-label="Recording">
              Recording {clock(seconds)}. Keep this page open.
            </span>
          </>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={disabled}
            onClick={() => void start()}
          >
            {label}
          </button>
        )}
      </div>
      <ErrorNote error={error} />
    </>
  );
}
