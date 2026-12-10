import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { pendingCalls } from './api.js';

/** What the AI is doing: the strip turns faster while it works and flares when something is done. */
export type Mood = 'idle' | 'listening' | 'thinking' | 'happy' | 'running';

/** Turns per second around the strip's own loop, by mood. */
const SPEED: Record<Mood, number> = {
  idle: 0.06,
  listening: 0.12,
  thinking: 0.45,
  running: 0.35,
  happy: 0.8,
};
/** Only count slow work, so quick saves do not make it flicker. */
const RUN_AFTER_MS = 700;
const CHEER_EVENT = 'sam:cheer';
const SEGMENTS = 120;
const HALF_WIDTH = 0.6;

/** Makes every Möbius strip on screen flare for a moment: call it after something worth celebrating. */
export function cheer(): void {
  window.dispatchEvent(new Event(CHEER_EVENT));
}

type Rgb = [number, number, number];

function hex(c: string): Rgb {
  const h = c.trim().replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The Siri colours as a closed loop, so the strip's one edge-to-edge band has no seam. */
function loopColour(stops: Rgb[], t: number): Rgb {
  const x = (((t % 1) + 1) % 1) * stops.length;
  const i = Math.floor(x);
  const a = stops[i % stops.length] ?? [0, 0, 0];
  const b = stops[(i + 1) % stops.length] ?? [0, 0, 0];
  const f = x - i;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/** A point on the Möbius strip: u goes once around (0..2π), v across the band (-w..w). */
export function mobiusPoint(u: number, v: number): [number, number, number] {
  const r = 1 + (v / 2) * Math.cos(u / 2);
  return [r * Math.cos(u), r * Math.sin(u), (v / 2) * Math.sin(u / 2)];
}

/**
 * SAM's AI, drawn as a turning Möbius strip in the Siri colours: one side, one edge, no end.
 * It drifts slowly when idle, tilts toward the pointer, speeds up while the AI thinks or the app
 * waits on slow work, and flares when poked or when something is done.
 * Purely decorative: the controls around it carry the words.
 */
export function Mobius({
  mood = 'idle',
  size = 64,
  className,
}: {
  mood?: Mood;
  size?: number;
  className?: string;
}) {
  const reduce = useReducedMotion() === true;
  const ref = useRef<HTMLCanvasElement>(null);
  const [poked, setPoked] = useState(0);
  const [cheering, setCheering] = useState(false);
  const [loading, setLoading] = useState(false);

  const shown: Mood =
    poked > 0 || cheering ? 'happy' : mood !== 'idle' ? mood : loading ? 'running' : 'idle';
  // The drawing loop reads the mood from here, so changing it never restarts the loop.
  const speed = useRef(SPEED[shown]);
  speed.current = SPEED[shown];

  useEffect(() => {
    if (poked === 0) return;
    const t = setTimeout(() => {
      setPoked(0);
    }, 1200);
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
      }, 1800);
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

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (canvas == null || ctx == null) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    const css = getComputedStyle(canvas);
    // Back through orange and sky, never rose straight into blue, which blends to purple.
    const stops = [1, 2, 3, 4, 3, 2].map((n) =>
      hex(css.getPropertyValue(`--siri-${String(n)}`) || '#0a84ff'),
    );

    // Two rows of quads across the band, so the light changes across it.
    const grid: [number, number, number][][] = [];
    for (let i = 0; i <= SEGMENTS; i++) {
      const u = (i / SEGMENTS) * Math.PI * 2;
      grid.push([-HALF_WIDTH, 0, HALF_WIDTH].map((v) => mobiusPoint(u, v)));
    }

    let phase = 0; // where the colour band is along the strip
    let spin = 0; // how far the strip has turned
    let tiltX = 0;
    let tiltY = 0;
    let aimX = 0;
    let aimY = 0;
    let last = performance.now();
    let frame = 0;

    const onMove = (e: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      const dx = (e.clientX - (box.left + box.width / 2)) / 400;
      const dy = (e.clientY - (box.top + box.height / 2)) / 400;
      aimX = Math.max(-1, Math.min(1, dx)) * 0.5;
      aimY = Math.max(-1, Math.min(1, dy)) * 0.5;
    };

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      spin += dt * speed.current * Math.PI * 2;
      phase += dt * (0.08 + speed.current * 0.6);
      tiltX += (aimY - tiltX) * Math.min(1, dt * 4);
      tiltY += (aimX - tiltY) * Math.min(1, dt * 4);

      // Turn the strip: around its own axis, then a fixed lean so the twist shows, then the pointer tilt.
      const lean = 0.7 + tiltX;
      const [ca, sa] = [Math.cos(spin), Math.sin(spin)];
      const [cb, sb] = [Math.cos(lean), Math.sin(lean)];
      const [cc, sc] = [Math.cos(tiltY), Math.sin(tiltY)];
      const turn = ([x, y, z]: [number, number, number]): [number, number, number] => {
        const x1 = x * ca - y * sa;
        const y1 = x * sa + y * ca;
        const y2 = y1 * cb - z * sb;
        const z2 = y1 * sb + z * cb;
        return [x1 * cc + z2 * sc, y2, -x1 * sc + z2 * cc];
      };
      const pts = grid.map((row) => row.map(turn));

      const w = canvas.width;
      const scale = w * 0.32;
      const quads: { z: number; p: [number, number, number][]; c: Rgb; light: number }[] = [];
      for (let i = 0; i < SEGMENTS; i++) {
        for (let j = 0; j < 2; j++) {
          const a = pts[i]?.[j];
          const b = pts[i + 1]?.[j];
          const c = pts[i + 1]?.[j + 1];
          const d = pts[i]?.[j + 1];
          if (a === undefined || b === undefined || c === undefined || d === undefined) continue;
          // Face normal; the strip has one side, so light both faces the same.
          const ux = c[0] - a[0];
          const uy = c[1] - a[1];
          const uz = c[2] - a[2];
          const vx = d[0] - b[0];
          const vy = d[1] - b[1];
          const vz = d[2] - b[2];
          const nz = ux * vy - uy * vx;
          const len = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, nz) || 1;
          quads.push({
            z: (a[2] + b[2] + c[2] + d[2]) / 4,
            p: [a, b, c, d],
            c: loopColour(stops, i / SEGMENTS + phase),
            light: 0.55 + 0.45 * Math.abs(nz / len),
          });
        }
      }
      quads.sort((q, r) => q.z - r.z);

      ctx.clearRect(0, 0, w, w);
      ctx.lineJoin = 'round';
      ctx.lineWidth = 0.6 * dpr;
      for (const q of quads) {
        const depth = 0.85 + 0.15 * ((q.z + 1.3) / 2.6);
        const [r, g, b] = q.c.map((v) =>
          Math.round(Math.min(255, v * q.light * depth + 40 * (q.light - 0.55))),
        ) as Rgb;
        const colour = `rgb(${String(r)} ${String(g)} ${String(b)})`;
        ctx.fillStyle = colour;
        ctx.strokeStyle = colour; // hides the hairline gaps between quads
        ctx.beginPath();
        q.p.forEach(([x, y], k) => {
          const px = w / 2 + x * scale;
          const py = w / 2 + y * scale;
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      if (!reduce) frame = requestAnimationFrame(draw);
    };

    if (!reduce) window.addEventListener('pointermove', onMove, { passive: true });
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
    };
  }, [size, reduce]);

  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      className={`ai-mark ai-mark-${shown} ${className ?? ''}`}
      style={{ width: size, height: size }}
      onPointerDown={() => {
        setPoked((n) => n + 1);
      }}
    />
  );
}
