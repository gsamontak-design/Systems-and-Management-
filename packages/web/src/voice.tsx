import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from './api.js';
import { base64 } from './screens/RecordCards.js';
import { Recorder } from './screens/Recorder.js';
import { ErrorNote, useAction } from './ui.js';

/**
 * Talking with the AI. What you say is written down on this Mac and put in the message box: it
 * is asked only when you press Send, and changes still wait for "Do it". Answers are read by a
 * voice that is on this computer; voices that work over the internet are never used.
 */
const KEY = 'sam-read-aloud';
/** Seconds; the server takes about two minutes of sound. */
const MOST = 110;

export interface Voice {
  /** Whether this computer has a voice of its own. */
  able: boolean;
  on: boolean;
  setOn: (on: boolean) => void;
  reading: string | null;
  read: (text: string) => void;
  stop: () => void;
}

const synth = () => (window as { speechSynthesis?: SpeechSynthesis }).speechSynthesis ?? null;

/** A voice on this computer, in the language of this window when there is one. */
function ownVoice(): SpeechSynthesisVoice | null {
  const own = (synth()?.getVoices() ?? []).filter((v) => v.localService);
  const language = navigator.language.slice(0, 2);
  const fits = own.filter((v) => v.lang.startsWith(language));
  return fits.find((v) => v.default) ?? fits[0] ?? own.find((v) => v.default) ?? own[0] ?? null;
}

/** `latest` is the newest answer: read by itself while that is switched on. */
export function useReadAloud(latest: string | null): Voice {
  const [able, setAble] = useState(() => ownVoice() !== null);
  const [on, setOnState] = useState(() => localStorage.getItem(KEY) === 'yes');
  const [reading, setReading] = useState<string | null>(null);
  const seen = useRef(latest);

  useEffect(() => {
    const s = synth();
    if (s === null) return;
    // Browsers find their voices a moment after the page opens.
    const look = () => {
      setAble(ownVoice() !== null);
    };
    s.addEventListener('voiceschanged', look);
    return () => {
      s.removeEventListener('voiceschanged', look);
      s.cancel();
    };
  }, []);

  const stop = useCallback(() => {
    synth()?.cancel();
    setReading(null);
  }, []);
  const read = useCallback((text: string) => {
    const s = synth();
    const voice = ownVoice();
    if (s === null || voice === null) return;
    s.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/[*_`#]+/g, ' '));
    u.voice = voice;
    u.lang = voice.lang;
    const over = () => {
      setReading((r) => (r === text ? null : r));
    };
    u.onend = over;
    u.onerror = over;
    setReading(text);
    s.speak(u);
  }, []);
  useEffect(() => {
    if (latest !== null && latest !== seen.current && on) read(latest);
    seen.current = latest;
  }, [latest, on, read]);

  return {
    able,
    on,
    setOn: (next) => {
      localStorage.setItem(KEY, next ? 'yes' : 'no');
      setOnState(next);
      if (!next) stop();
    },
    reading,
    read,
    stop,
  };
}

/** Reads one answer aloud, or stops. */
export function ReadAloud({ voice, text }: { voice: Voice; text: string }) {
  if (!voice.able) return null;
  const now = voice.reading === text;
  return (
    <button
      type="button"
      className="link small"
      onClick={() => {
        if (now) voice.stop();
        else voice.read(text);
      }}
    >
      {now ? 'Stop reading' : 'Read this aloud'}
    </button>
  );
}

export function SpeakButton({
  voice,
  speak,
  disabled,
  onWords,
}: {
  voice: Voice;
  /** Whether this Mac can write down speech. */
  speak: boolean;
  disabled: boolean;
  onWords: (words: string) => void;
}) {
  const action = useAction();
  if (!speak && !voice.able) return null;
  return (
    <div className="voice-row small">
      {speak ? (
        <Recorder
          label={action.busy ? 'Writing it down…' : 'Speak'}
          most={MOST}
          disabled={disabled || action.busy}
          onActive={(active) => {
            // So SAM doesn't hear itself.
            if (active) voice.stop();
          }}
          onDone={({ blob }) => {
            void action.run(async () => {
              const { text } = await call<{ text: string }>('speakToText', {
                sound: await base64(blob),
              });
              onWords(text);
            });
          }}
        />
      ) : null}
      {voice.able ? (
        <label className="row">
          <input
            type="checkbox"
            checked={voice.on}
            onChange={(e) => {
              voice.setOn(e.target.checked);
            }}
          />
          Read answers aloud
        </label>
      ) : null}
      <ErrorNote error={action.error} />
    </div>
  );
}
