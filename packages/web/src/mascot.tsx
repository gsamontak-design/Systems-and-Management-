import { useEffect, useId, useRef, useState } from 'react';
import { motion, useReducedMotion, useSpring } from 'motion/react';

export type Mood = 'idle' | 'listening' | 'thinking' | 'happy';

/** How far the pupils may travel from the middle of each eye, in SVG units. */
const LOOK = 3.2;

/**
 * Lotl, SAM's assistant: a white-faced axolotl with green gills and a green mustache, whose eyes follow the pointer.
 * It thinks while the AI works, smiles when something is done, and twirls its mustache when poked.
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
  // Springs, so the eyes glide after the pointer instead of snapping to it.
  const eyeX = useSpring(0, { stiffness: 260, damping: 24 });
  const eyeY = useSpring(0, { stiffness: 260, damping: 24 });
  const [poked, setPoked] = useState(0);
  const id = useId().replace(/:/g, '');
  const fill = `mascot-body-${id}`;
  const glow = `mascot-glow-${id}`;

  useEffect(() => {
    if (reduce) return;
    if (mood === 'thinking') {
      // Looks up and away while it works.
      eyeX.set(LOOK * 0.7);
      eyeY.set(-LOOK * 0.8);
      return;
    }
    if (mood === 'listening') {
      eyeX.set(0);
      eyeY.set(LOOK);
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
  }, [mood, reduce, eyeX, eyeY]);

  // A poke makes it smile for a moment.
  useEffect(() => {
    if (poked === 0) return;
    const t = setTimeout(() => {
      setPoked(0);
    }, 1100);
    return () => {
      clearTimeout(t);
    };
  }, [poked]);

  const shown: Mood = poked > 0 ? 'happy' : mood;
  const happy = shown === 'happy';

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
        <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--mascot-top)" />
          <stop offset="1" stopColor="var(--mascot-bottom)" />
        </linearGradient>
        {/* The one colour in SAM: Siri-like blue, sky, orange and rose across the gills. */}
        <linearGradient id={glow} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--siri-1)" />
          <stop offset="0.35" stopColor="var(--siri-2)" />
          <stop offset="0.7" stopColor="var(--siri-3)" />
          <stop offset="1" stopColor="var(--siri-4)" />
        </linearGradient>
      </defs>
      <g className="mascot-bob">
        {/* Feathery gills, three each side. They sway when the axolotl is poked. */}
        <g className="mascot-gills" key={`gills-${String(poked)}`} fill={`url(#${glow})`}>
          <g className="mascot-gills-left">
            <path d="M28 50 C20 40 10 34 4 36 C2 40 8 46 26 54 Z" />
            <path d="M24 61 C16 58 6 56 1 60 C4 65 12 65 24 64 Z" />
            <path d="M26 72 C18 76 10 84 6 88 C10 91 18 86 28 77 Z" />
          </g>
          <g className="mascot-gills-right">
            <path d="M92 50 C100 40 110 34 116 36 C118 40 112 46 94 54 Z" />
            <path d="M96 61 C104 58 114 56 119 60 C116 65 108 65 96 64 Z" />
            <path d="M94 72 C102 76 110 84 114 88 C110 91 102 86 92 77 Z" />
          </g>
          <g fill="var(--mascot-gill-dark)">
            <circle cx="6" cy="37" r="2.6" />
            <circle cx="3" cy="60" r="2.6" />
            <circle cx="8" cy="87" r="2.6" />
            <circle cx="114" cy="37" r="2.6" />
            <circle cx="117" cy="60" r="2.6" />
            <circle cx="112" cy="87" r="2.6" />
          </g>
        </g>
        <ellipse
          cx="60"
          cy="64"
          rx="40"
          ry="33"
          fill={`url(#${fill})`}
          stroke="var(--mascot-edge)"
          strokeWidth="3"
        />
        {/* Cheeks */}
        <ellipse
          cx="33"
          cy="76"
          rx="7"
          ry="4.5"
          fill="var(--mascot-cheek)"
          opacity={happy ? 0.95 : 0.6}
        />
        <ellipse
          cx="87"
          cy="76"
          rx="7"
          ry="4.5"
          fill="var(--mascot-cheek)"
          opacity={happy ? 0.95 : 0.6}
        />
        {happy ? (
          <g stroke="var(--mascot-ink)" strokeWidth="3.5" strokeLinecap="round" fill="none">
            <path d="M34 61 Q40 54 46 61" />
            <path d="M74 61 Q80 54 86 61" />
          </g>
        ) : (
          <g className="mascot-eyes">
            <motion.g style={{ x: eyeX, y: eyeY }}>
              <circle cx="40" cy="60" r="7.5" fill="var(--mascot-ink)" />
              <circle cx="80" cy="60" r="7.5" fill="var(--mascot-ink)" />
              <circle cx="42.4" cy="57.4" r="2.2" fill="#fff" />
              <circle cx="82.4" cy="57.4" r="2.2" fill="#fff" />
              <circle cx="38.4" cy="62.6" r="1" fill="#fff" opacity="0.8" />
              <circle cx="78.4" cy="62.6" r="1" fill="#fff" opacity="0.8" />
            </motion.g>
          </g>
        )}
        {/* The mustache: it twitches now and then, and twirls when poked. */}
        <g className="mascot-stache" key={`stache-${String(poked)}`} fill="var(--mascot-stache)">
          <path d="M60 72 C55 69 47 69 43 73 C40 76 36 77 33 74 C34 79 40 82 46 79 C51 77 56 76 60 76 Z" />
          <path d="M60 72 C65 69 73 69 77 73 C80 76 84 77 87 74 C86 79 80 82 74 79 C69 77 64 76 60 76 Z" />
        </g>
        {shown === 'thinking' ? (
          <ellipse cx="60" cy="85" rx="3.5" ry="3" fill="var(--mascot-ink)" />
        ) : (
          <path
            d={happy ? 'M50 81 Q60 93 70 81' : 'M52 83 Q60 89 68 83'}
            stroke="var(--mascot-ink)"
            strokeWidth="3"
            strokeLinecap="round"
            fill={happy ? 'var(--mascot-mouth)' : 'none'}
          />
        )}
      </g>
      {shown === 'thinking' ? (
        <g className="mascot-dots" fill={`url(#${glow})`}>
          <circle cx="100" cy="20" r="4" />
          <circle cx="108" cy="12" r="3" />
          <circle cx="114" cy="4" r="2" />
        </g>
      ) : null}
    </motion.svg>
  );
}
