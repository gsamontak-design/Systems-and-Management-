import { useEffect, useId, useRef, useState } from 'react';
import { motion, useReducedMotion, useSpring, useTransform } from 'motion/react';
import { pendingCalls } from './api.js';

/**
 * What the axolotl is doing. `thinking` is the working pose (glasses and laptop),
 * `happy` is cheering. `sleeping` and `running` are also picked by the mascot itself:
 * it naps when nobody has touched the app for a while and runs while the app waits on slow work.
 */
export type Mood = 'idle' | 'listening' | 'thinking' | 'happy' | 'sleeping' | 'running';

/** How far the pupils may travel from the middle of each eye, in SVG units. */
const LOOK = 2;
/** Nap after this long with no pointer, key or scroll. */
const SLEEP_MS = 90_000;
/** Only run for slow work, so quick saves do not make it twitch. */
const RUN_AFTER_MS = 700;
const CHEER_EVENT = 'sam:cheer';

/** Makes every mascot on screen cheer for a moment: call it after something worth celebrating. */
export function cheer(): void {
  window.dispatchEvent(new Event(CHEER_EVENT));
}

/** A feathery gill frond from its root to its tip, as a leaf shape. */
function frond(x0: number, y0: number, x1: number, y1: number, w: number): string {
  const mx = (x0 + x1) / 2;
  const my = (y0 + y1) / 2;
  const l = Math.hypot(x1 - x0, y1 - y0);
  const nx = (-(y1 - y0) / l) * w;
  const ny = ((x1 - x0) / l) * w;
  const p = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;
  return `M${p(x0, y0)} Q${p(mx + nx, my + ny)} ${p(x1, y1)} Q${p(mx - nx, my - ny)} ${p(x0, y0)} Z`;
}

/** Left-side fronds (the right side is a mirror): root, tip, half-width and pastel stops root to tip. */
const FRONDS = [
  { from: [38, 33], to: [25, 8], w: 8, stops: ['#ffd7b0', '#ffa9c4'] },
  { from: [31, 43], to: [6, 29], w: 8, stops: ['#a9dcff', '#b9efc9', '#fff0a0'] },
  { from: [30, 55], to: [7, 59], w: 7.5, stops: ['#b9efc9', '#a6cfff'] },
] as const;

/** A four-point sparkle. */
function star(cx: number, cy: number, r: number): string {
  const k = r * 0.28;
  return `M${String(cx)} ${String(cy - r)} Q${String(cx + k)} ${String(cy - k)} ${String(cx + r)} ${String(cy)} Q${String(cx + k)} ${String(cy + k)} ${String(cx)} ${String(cy + r)} Q${String(cx - k)} ${String(cy + k)} ${String(cx - r)} ${String(cy)} Q${String(cx - k)} ${String(cy - k)} ${String(cx)} ${String(cy - r)} Z`;
}

/**
 * Lotl, SAM's assistant: a chubby white axolotl with pastel rainbow gills and tail.
 * Idle it breathes, blinks, sways its gills, waves now and then and follows the pointer with its eyes.
 * It works at a laptop while the AI thinks, cheers when something is done or poked, runs while the
 * app waits on slow work and naps when nobody has touched the app for a while.
 * Purely decorative: the controls around it carry the words.
 */
export function Mascot({
  mood = 'idle',
  size = 64,
  className,
}: {
  mood?: Mood;
  size?: number;
  className?: string;
}) {
  const reduce = useReducedMotion() === true;
  const ref = useRef<SVGSVGElement>(null);
  // Springs, so the eyes and head glide after the pointer instead of snapping to it.
  const eyeX = useSpring(0, { stiffness: 260, damping: 24 });
  const eyeY = useSpring(0, { stiffness: 260, damping: 24 });
  const tilt = useTransform(eyeX, (x) => x * 1.6);
  const [poked, setPoked] = useState(0);
  const [cheering, setCheering] = useState(false);
  const [loading, setLoading] = useState(false);
  const [asleep, setAsleep] = useState(false);
  const id = useId().replace(/:/g, '');
  const u = (name: string) => `mascot-${name}-${id}`;

  const shown: Mood =
    poked > 0 || cheering
      ? 'happy'
      : mood !== 'idle'
        ? mood
        : loading
          ? 'running'
          : asleep
            ? 'sleeping'
            : 'idle';

  // Eyes: follow the pointer when free, look at the work otherwise.
  useEffect(() => {
    if (reduce) return;
    if (shown === 'thinking' || shown === 'listening') {
      eyeX.set(0);
      eyeY.set(LOOK);
      return;
    }
    if (shown === 'running') {
      eyeX.set(-LOOK);
      eyeY.set(0);
      return;
    }
    const onMove = (e: PointerEvent) => {
      const box = ref.current?.getBoundingClientRect();
      if (box === undefined || box.width === 0) return;
      const dx = e.clientX - (box.left + box.width / 2);
      const dy = e.clientY - (box.top + box.height / 2);
      const dist = Math.hypot(dx, dy);
      // Close by, the eyes move a little; further away they reach the edge of the eye.
      const reach = Math.min(1, dist / 240) * LOOK;
      eyeX.set(dist === 0 ? 0 : (dx / dist) * reach);
      eyeY.set(dist === 0 ? 0 : (dy / dist) * reach);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
    };
  }, [shown, reduce, eyeX, eyeY]);

  // A poke makes it cheer for a moment.
  useEffect(() => {
    if (poked === 0) return;
    const t = setTimeout(() => {
      setPoked(0);
    }, 1200);
    return () => {
      clearTimeout(t);
    };
  }, [poked]);

  // Cheers from elsewhere in the app (a deal won, a contact started on an automation).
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

  // Runs while the app waits on slow work.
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

  // Naps when nobody has touched the app for a while; any touch wakes it.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const wake = () => {
      setAsleep(false);
      clearTimeout(t);
      t = setTimeout(() => {
        setAsleep(true);
      }, SLEEP_MS);
    };
    const kinds = ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const;
    for (const k of kinds) window.addEventListener(k, wake, { passive: true });
    wake();
    return () => {
      for (const k of kinds) window.removeEventListener(k, wake);
      clearTimeout(t);
    };
  }, []);

  const edge = { stroke: 'var(--mascot-edge)', strokeWidth: 2, strokeLinejoin: 'round' } as const;
  const ink = 'var(--mascot-ink)';

  const gillSide = (cls: string) => (
    <g className={cls}>
      {FRONDS.map((f, i) => {
        const d = frond(f.from[0], f.from[1], f.to[0], f.to[1], f.w);
        return (
          <g key={i}>
            <path
              d={d}
              fill={`url(#${u(`g${String(i)}`)})`}
              opacity="0.55"
              filter={`url(#${u('glow')})`}
            />
            {/* A dotted stroke with round caps gives the frond its frilly edge. */}
            <path
              d={d}
              fill={`url(#${u(`g${String(i)}`)})`}
              stroke={`url(#${u(`g${String(i)}`)})`}
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeDasharray="0 3"
            />
            <path
              d={`M${String(f.from[0])} ${String(f.from[1])} L${String(f.to[0])} ${String(f.to[1])}`}
              stroke="#fff"
              strokeOpacity="0.7"
              strokeWidth="1.1"
              strokeLinecap="round"
            />
          </g>
        );
      })}
    </g>
  );

  const eyes = () => {
    if (shown === 'sleeping') {
      return (
        <g stroke={ink} strokeWidth="2" strokeLinecap="round" fill="none">
          <path d="M42 51 Q47 55 52 51" />
          <path d="M68 51 Q73 55 78 51" />
        </g>
      );
    }
    if (shown === 'happy') {
      // Starry eyes.
      return (
        <g>
          <circle cx="47" cy="50" r="5.6" fill={ink} />
          <circle cx="73" cy="50" r="5.6" fill={ink} />
          <path d={star(47, 50, 3.6)} fill="#fff" />
          <path d={star(73, 50, 3.6)} fill="#fff" />
        </g>
      );
    }
    return (
      <g className="mascot-eyes">
        <motion.g style={{ x: eyeX, y: eyeY }}>
          <circle cx="47" cy="50" r="5.4" fill={ink} />
          <circle cx="73" cy="50" r="5.4" fill={ink} />
          <circle cx="48.8" cy="47.9" r="1.9" fill="#fff" />
          <circle cx="74.8" cy="47.9" r="1.9" fill="#fff" />
          <circle cx="45.6" cy="52.2" r="0.8" fill="#fff" opacity="0.8" />
          <circle cx="71.6" cy="52.2" r="0.8" fill="#fff" opacity="0.8" />
        </motion.g>
      </g>
    );
  };

  const mouth = () => {
    if (shown === 'thinking') {
      return (
        <path
          d="M56 61 Q60 59.5 64 61"
          stroke={ink}
          strokeWidth="1.6"
          strokeLinecap="round"
          fill="none"
        />
      );
    }
    if (shown === 'sleeping' || shown === 'listening') {
      return (
        <path
          d="M55 59.5 Q57.5 62 60 59.5 Q62.5 62 65 59.5"
          stroke={ink}
          strokeWidth="1.6"
          strokeLinecap="round"
          fill="none"
        />
      );
    }
    const big = shown === 'happy' || shown === 'running';
    const d = big
      ? 'M50 58 Q60 73 70 58 Q60 61 50 58 Z'
      : 'M52.5 58.5 Q60 68 67.5 58.5 Q60 60.5 52.5 58.5 Z';
    return (
      <g>
        <path
          d={d}
          fill="var(--mascot-mouth)"
          stroke={ink}
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <ellipse
          cx="60"
          cy={big ? 66 : 63.6}
          rx={big ? 5 : 3.6}
          ry={big ? 2.6 : 1.7}
          fill="var(--mascot-cheek)"
        />
      </g>
    );
  };

  return (
    <motion.svg
      ref={ref}
      viewBox="0 0 120 120"
      width={size}
      height={size}
      aria-hidden="true"
      className={`mascot mascot-${shown} ${className ?? ''}`}
      onPointerDown={() => {
        setPoked((n) => n + 1);
      }}
      whileTap={reduce ? {} : { scale: 0.94 }}
      transition={{ type: 'spring', duration: 0.35, bounce: 0.3 }}
    >
      <defs>
        <radialGradient id={u('skin')} cx="0.4" cy="0.3" r="0.85">
          <stop offset="0" stopColor="var(--mascot-top)" />
          <stop offset="1" stopColor="var(--mascot-bottom)" />
        </radialGradient>
        <linearGradient
          id={u('tail')}
          gradientUnits="userSpaceOnUse"
          x1="76"
          y1="96"
          x2="110"
          y2="86"
        >
          <stop offset="0" stopColor="var(--mascot-top)" />
          <stop offset="0.4" stopColor="#ffb4c8" />
          <stop offset="0.6" stopColor="#fff0a6" />
          <stop offset="0.8" stopColor="#b9efc9" />
          <stop offset="1" stopColor="#a9dcff" />
        </linearGradient>
        {FRONDS.map((f, i) => (
          <linearGradient
            key={i}
            id={u(`g${String(i)}`)}
            gradientUnits="userSpaceOnUse"
            x1={f.from[0]}
            y1={f.from[1]}
            x2={f.to[0]}
            y2={f.to[1]}
          >
            {f.stops.map((c, n) => (
              <stop key={c} offset={n / (f.stops.length - 1)} stopColor={c} />
            ))}
          </linearGradient>
        ))}
        <filter id={u('glow')} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.4" />
        </filter>
      </defs>

      <ellipse
        className="mascot-shadow"
        cx="60"
        cy="115"
        rx="24"
        ry="3.2"
        fill="var(--mascot-edge)"
        opacity="0.1"
      />
      {shown === 'sleeping' ? (
        <g className="mascot-cloud" fill="#dff0ff" opacity="0.85">
          <ellipse cx="60" cy="110" rx="36" ry="7" />
          <circle cx="36" cy="106" r="7" />
          <circle cx="50" cy="104" r="8" />
          <circle cx="70" cy="104" r="8" />
          <circle cx="84" cy="106" r="7" />
        </g>
      ) : null}

      <g className="mascot-fig">
        <g className="mascot-tail">
          <path
            d="M74 92 C86 97 98 96 106 86 C110 82 113 86 110 91 C103 102 88 106 74 102 Z"
            fill={`url(#${u('tail')})`}
            {...edge}
          />
        </g>
        <g className="mascot-leg mascot-leg-l">
          <path
            d="M46 99 C45 105 44 109 42 111.5 C46 114 52 114 55 112 C55.5 108 55.5 104 55 99 Z"
            fill={`url(#${u('skin')})`}
            {...edge}
          />
        </g>
        <g className="mascot-leg mascot-leg-r">
          <path
            d="M74 99 C75 105 76 109 78 111.5 C74 114 68 114 65 112 C64.5 108 64.5 104 65 99 Z"
            fill={`url(#${u('skin')})`}
            {...edge}
          />
        </g>
        <g className="mascot-breathe">
          <path
            d="M42 72 C37 86 40 105 60 106 C80 105 83 86 78 72 Z"
            fill={`url(#${u('skin')})`}
            {...edge}
          />
          <ellipse
            cx="60"
            cy="91"
            rx="10"
            ry="11.5"
            fill="none"
            stroke="var(--mascot-edge)"
            strokeWidth="1.3"
            opacity="0.6"
          />
        </g>

        <motion.g style={{ rotate: reduce ? 0 : tilt }}>
          <g className="mascot-head">
            <g className="mascot-gills">
              {gillSide('mascot-gill mascot-gill-l')}
              <g transform="matrix(-1 0 0 1 120 0)">{gillSide('mascot-gill mascot-gill-r')}</g>
            </g>
            <ellipse cx="60" cy="50" rx="33" ry="27" fill={`url(#${u('skin')})`} {...edge} />
            <ellipse
              cx="47"
              cy="31"
              rx="8"
              ry="3.4"
              fill="#fff"
              opacity="0.85"
              transform="rotate(-18 47 31)"
            />
            <ellipse
              cx="38.5"
              cy="59"
              rx="5"
              ry="3"
              fill="var(--mascot-cheek)"
              opacity={shown === 'happy' ? 0.95 : 0.7}
            />
            <ellipse
              cx="81.5"
              cy="59"
              rx="5"
              ry="3"
              fill="var(--mascot-cheek)"
              opacity={shown === 'happy' ? 0.95 : 0.7}
            />
            <circle cx="57.5" cy="55" r="0.9" fill={ink} />
            <circle cx="62.5" cy="55" r="0.9" fill={ink} />
            {eyes()}
            {shown === 'running' ? (
              <g stroke={ink} strokeWidth="1.8" strokeLinecap="round">
                <path d="M41 41.5 L51 44" />
                <path d="M79 41.5 L69 44" />
              </g>
            ) : null}
            {mouth()}
            {shown === 'thinking' ? (
              <g className="mascot-glasses" fill="none" stroke="#3a3a3c" strokeWidth="2">
                <circle cx="47" cy="50" r="8.5" fill="#fff" fillOpacity="0.15" />
                <circle cx="73" cy="50" r="8.5" fill="#fff" fillOpacity="0.15" />
                <path d="M55.5 49.5 Q60 47.5 64.5 49.5 M38.5 48.5 L30 46 M81.5 48.5 L90 46" />
              </g>
            ) : null}
          </g>
        </motion.g>
        <g className="mascot-arm mascot-arm-l">
          <path
            d="M47 76 C40 80 32 86 29 90 C27 93.5 31 95.5 33.5 93 C37 89.5 42 86.5 48 84.5 Z"
            fill={`url(#${u('skin')})`}
            {...edge}
          />
          {/* Hides the seam where the arm meets the body. */}
          <circle cx="47" cy="80.5" r="3.6" fill="var(--mascot-top)" />
        </g>
        <g className="mascot-arm mascot-arm-r">
          <path
            d="M73 76 C80 80 88 86 91 90 C93 93.5 89 95.5 86.5 93 C83 89.5 78 86.5 72 84.5 Z"
            fill={`url(#${u('skin')})`}
            {...edge}
          />
          {/* Hides the seam where the arm meets the body. */}
          <circle cx="73" cy="80.5" r="3.6" fill="var(--mascot-top)" />
        </g>
        {shown === 'thinking' ? (
          <g className="mascot-laptop">
            <rect
              x="41"
              y="80"
              width="38"
              height="22"
              rx="3"
              fill="#c9ccd3"
              stroke="var(--mascot-edge)"
              strokeWidth="1.6"
            />
            <circle cx="60" cy="91" r="2.4" fill="#eef0f3" />
            <rect
              x="36"
              y="101"
              width="48"
              height="4"
              rx="2"
              fill="#aeb2ba"
              stroke="var(--mascot-edge)"
              strokeWidth="1.4"
            />
          </g>
        ) : null}
      </g>

      {shown === 'sleeping' ? (
        <g className="mascot-zzz" fontFamily="var(--font-text)" fontWeight="700" fill="#8fc6f0">
          <text x="88" y="30" fontSize="10">
            z
          </text>
          <text x="96" y="20" fontSize="13">
            z
          </text>
          <text x="106" y="9" fontSize="16">
            z
          </text>
        </g>
      ) : null}
      {shown === 'happy' ? (
        <g className="mascot-confetti">
          <path d={star(14, 20, 4)} fill="#ffd36e" />
          <path d={star(106, 14, 5)} fill="#ffd36e" />
          <path d={star(104, 64, 3)} fill="#a9dcff" />
          <path d={star(10, 70, 3)} fill="#ffb4c8" />
          <rect
            x="24"
            y="6"
            width="3"
            height="6"
            rx="1"
            fill="#a9dcff"
            transform="rotate(25 25 9)"
          />
          <rect
            x="92"
            y="28"
            width="3"
            height="6"
            rx="1"
            fill="#ffb4c8"
            transform="rotate(-30 93 31)"
          />
          <rect
            x="16"
            y="44"
            width="3"
            height="6"
            rx="1"
            fill="#b9efc9"
            transform="rotate(40 17 47)"
          />
          <rect
            x="100"
            y="44"
            width="3"
            height="6"
            rx="1"
            fill="#ffd7b0"
            transform="rotate(-15 101 47)"
          />
        </g>
      ) : null}
      {shown === 'thinking' ? (
        <g className="mascot-bulb">
          <circle
            cx="103"
            cy="22"
            r="6"
            fill="#ffe27a"
            stroke="var(--mascot-edge)"
            strokeWidth="1.4"
          />
          <rect
            x="100"
            y="28"
            width="6"
            height="4"
            rx="1"
            fill="#aeb2ba"
            stroke="var(--mascot-edge)"
            strokeWidth="1.2"
          />
          <g stroke="#ffc94d" strokeWidth="1.5" strokeLinecap="round">
            <path d="M103 11 V8 M112 14 L114.5 12 M94 14 L91.5 12 M114 22 H117" />
          </g>
        </g>
      ) : null}
      {shown === 'running' ? (
        <g>
          <g
            className="mascot-speed"
            stroke="var(--mascot-edge)"
            strokeWidth="1.5"
            strokeLinecap="round"
            opacity="0.45"
          >
            <path d="M96 74 H114" />
            <path d="M100 82 H118" />
            <path d="M94 98 H110" />
          </g>
          <path
            className="mascot-sweat"
            d="M92 20 Q96 26 94 29 Q90 31 89 27 Q89 24 92 20 Z"
            fill="#a9dcff"
          />
        </g>
      ) : null}
    </motion.svg>
  );
}
