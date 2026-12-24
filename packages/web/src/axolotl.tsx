import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { pendingCalls } from './api.js';
import type { Clip } from './axolotl/motion.js';
import type { AxolotlScene } from './axolotl/scene.js';

/** What the AI is doing: the axolotl works at its laptop, runs, cheers or naps to match. */
export type Mood = 'idle' | 'listening' | 'thinking' | 'happy' | 'running';
/** The poses as still pictures: for people who ask for less motion, and until the 3D is ready. */
const STILLS: Record<Clip, string> = {
  idle: new URL('./axolotl/idle-still.webp', import.meta.url).href,
  wave: new URL('./axolotl/wave-still.webp', import.meta.url).href,
  cheer: new URL('./axolotl/cheer-still.webp', import.meta.url).href,
  work: new URL('./axolotl/work-still.webp', import.meta.url).href,
  run: new URL('./axolotl/run-still.webp', import.meta.url).href,
  sleep: new URL('./axolotl/sleep-still.webp', import.meta.url).href,
};
const DOING: Record<Mood, Clip> = {
  idle: 'idle',
  listening: 'idle',
  thinking: 'work',
  running: 'run',
  happy: 'cheer',
};
/** It waves this long when it first appears: two full waves. */
const HELLO_MS = 4000;
/** It naps after this long with nobody using SAM. */
const NAP_AFTER_MS = 120_000;
/** Only count slow work, so quick saves do not make it flicker. */
const RUN_AFTER_MS = 700;
const CHEER_EVENT = 'sam:cheer';

/** Makes every axolotl on screen cheer for a moment: call it after something worth celebrating. */
export function cheer(): void {
  window.dispatchEvent(new Event(CHEER_EVENT));
}

/**
 * SAM's AI, drawn as a 3D axolotl. It waves hello, turns to look at the pointer, leans in while you
 * type, works while the AI thinks, runs while the app waits on slow work, cheers when poked or
 * when something is done, and naps when nobody is around.
 * Purely decorative: the controls around it carry the words.
 */
export function Axolotl({
  mood = 'idle',
  size = 64,
  className,
}: {
  mood?: Mood;
  size?: number;
  className?: string;
}) {
  const reduce = useReducedMotion() === true;
  const ref = useRef<HTMLSpanElement>(null);
  const scene = useRef<AxolotlScene | null>(null);
  const [live, setLive] = useState(false);
  const [poked, setPoked] = useState(0);
  const [cheering, setCheering] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hello, setHello] = useState(true);
  const [hover, setHover] = useState(false);
  const [napping, setNapping] = useState(false);

  const shown: Mood =
    poked > 0 || cheering ? 'happy' : mood !== 'idle' ? mood : loading ? 'running' : 'idle';
  const clip: Clip =
    shown !== 'idle' ? DOING[shown] : napping ? 'sleep' : hello || hover ? 'wave' : 'idle';

  // The live 3D, fetched only when it is needed. Where it cannot run, the still picture stays.
  useEffect(() => {
    const box = ref.current;
    if (reduce || box === null) return;
    const canvas = document.createElement('canvas');
    let [gone, seen, frame, last] = [false, true, 0, 0];
    const watch = new IntersectionObserver(([e]) => {
      seen = e?.isIntersecting ?? true;
    });
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dt = (now - last) / 1000;
      // Asleep, 30 pictures a second are plenty.
      if (!seen || (scene.current?.motion.pose === 'sleep' && dt < 0.03)) return;
      last = now;
      scene.current?.step(dt);
    };
    void import('./axolotl/scene.js')
      .then(({ AxolotlScene }) => AxolotlScene.open(canvas, 'idle'))
      .then((s) => {
        if (gone) {
          s.close();
          return;
        }
        scene.current = s;
        s.resize(size, Math.min(window.devicePixelRatio, 2));
        box.append(canvas);
        watch.observe(box);
        setLive(true);
        frame = requestAnimationFrame(draw);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
      watch.disconnect();
      scene.current?.close();
      scene.current = null;
      canvas.remove();
      setLive(false);
    };
  }, [reduce, size]);
  useEffect(() => {
    const m = scene.current?.motion;
    if (!live || m === undefined) return;
    m.play(clip);
    m.listening = shown === 'listening';
  }, [live, clip, shown]);

  useEffect(() => {
    const t = setTimeout(() => {
      setHello(false);
    }, HELLO_MS);
    return () => {
      clearTimeout(t);
    };
  }, []);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const awake = (e?: PointerEvent | KeyboardEvent) => {
      setNapping(false);
      clearTimeout(t);
      t = setTimeout(() => {
        setNapping(true);
      }, NAP_AFTER_MS);
      const el = ref.current;
      if (reduce || el === null || !(e instanceof PointerEvent)) return;
      const box = el.getBoundingClientRect();
      scene.current?.motion.look(
        (e.clientX - (box.left + box.width / 2)) / 400,
        (e.clientY - (box.top + box.height / 2)) / 400,
      );
    };
    awake();
    window.addEventListener('pointermove', awake, { passive: true });
    window.addEventListener('keydown', awake);
    return () => {
      clearTimeout(t);
      window.removeEventListener('pointermove', awake);
      window.removeEventListener('keydown', awake);
    };
  }, [reduce]);

  useEffect(() => {
    if (poked === 0) return;
    const t = setTimeout(() => {
      setPoked(0);
    }, 3000);
    return () => {
      clearTimeout(t);
    };
  }, [poked]);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => {
      setCheering(true);
      clearTimeout(t);
      t = setTimeout(() => {
        setCheering(false);
      }, 3000);
    };
    window.addEventListener(CHEER_EVENT, on);
    return () => {
      window.removeEventListener(CHEER_EVENT, on);
      clearTimeout(t);
    };
  }, []);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => {
      clearTimeout(t);
      if (pendingCalls() === 0) {
        setLoading(false);
        return;
      }
      t = setTimeout(() => {
        setLoading(pendingCalls() > 0);
      }, RUN_AFTER_MS);
    };
    window.addEventListener('sam:busy', on);
    return () => {
      window.removeEventListener('sam:busy', on);
      clearTimeout(t);
    };
  }, []);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={`ai-mark ai-mark-${shown} ${className ?? ''}`}
      data-pose={clip}
      style={{ width: size, height: size }}
      onPointerEnter={() => {
        setHover(true);
      }}
      onPointerLeave={() => {
        setHover(false);
      }}
      onPointerDown={() => {
        setPoked((n) => n + 1);
      }}
    >
      {live ? null : <img src={STILLS[clip]} alt="" draggable={false} />}
    </span>
  );
}
