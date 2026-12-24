import { Quaternion, Vector3, type Object3D } from 'three';

/**
 * How the axolotl moves. Nothing here is a recording: each pose is a function of time, a change
 * of pose carries the speed the body already has into the new one (inertialization), the feet are
 * planted with two-bone leg solving, and the gills, tail and head hang on springs, so they lag,
 * swing and settle. Lengths are model units (the axolotl stands about 6 tall); angles are degrees.
 */
export type Clip = 'idle' | 'wave' | 'cheer' | 'work' | 'run' | 'sleep';
type Pose = Clip | 'crouch' | 'yawn';

const BONES =
  'root hips spine chest head armL foreL handL armR foreR handR thighL shinL footL thighR shinR footR tail1 tail2 tail3 tail4 tail5 gill11L gill12L gill21L gill22L gill31L gill32L gill11R gill12R gill21R gill22R gill31R gill32R'.split(
    ' ',
  );
const at = (name: string) => BONES.indexOf(name);
const [ROOT, HIPS, SPINE, CHEST, HEAD] = [0, 1, 2, 3, 4];
const TAIL = [1, 2, 3, 4, 5].map((i) => at(`tail${String(i)}`));
const SIDES = [
  { s: 1, n: 'L' },
  { s: -1, n: 'R' },
].map(({ s, n }) => ({
  s,
  arm: at(`arm${n}`),
  fore: at(`fore${n}`),
  hand: at(`hand${n}`),
  thigh: at(`thigh${n}`),
  shin: at(`shin${n}`),
  foot: at(`foot${n}`),
  gills: [1, 2, 3].map((i) => [at(`gill${String(i)}1${n}`), at(`gill${String(i)}2${n}`)]),
}));
const FACE = ['closed', 'frown', 'blink', 'focus', 'brow', 'star'] as const;
export type Face = Record<(typeof FACE)[number], number>;

const TAU = Math.PI * 2;
const RAD = Math.PI / 180;
const X = new Vector3(1, 0, 0);
const Y = new Vector3(0, 1, 0);
const Z = new Vector3(0, 0, 1);
/** An item that is known to be there. */
export function nth<T>(list: readonly T[], i: number): T {
  const x = list[i];
  if (x === undefined) throw new Error(`nothing at ${String(i)}`);
  return x;
}
const clamp = (v: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
export const smooth = (v: number, a: number, b: number) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** A cubic through (t, value, speed) keys, so speed never jumps. */
export function curve(keys: [number, number, number][], t: number): number {
  let i = 0;
  while (i < keys.length - 2 && t > nth(keys, i + 1)[0]) i++;
  const [t0, a, va] = nth(keys, i);
  const [t1, b, vb] = nth(keys, i + 1);
  const d = t1 - t0;
  const u = clamp((t - t0) / d);
  const [u2, u3] = [u * u, u * u * u];
  return (
    a * (2 * u3 - 3 * u2 + 1) +
    va * d * (u3 - 2 * u2 + u) +
    b * (3 * u2 - 2 * u3) +
    vb * d * (u3 - u2)
  );
}

/** One hop: sink, push off, fly as a thrown body does, land and give. */
const HOP = { period: 1.12, up: 0.34, down: 0.82, high: 0.8 };
const HOP_V = (4 * HOP.high) / (HOP.down - HOP.up);
function hop(t: number): { air: number; dip: number; speed: number } {
  const u = t % HOP.period;
  if (u >= HOP.up && u <= HOP.down) {
    const k = (u - HOP.up) / (HOP.down - HOP.up);
    return { air: 4 * HOP.high * k * (1 - k), dip: 0, speed: 1 - 2 * k };
  }
  const dip = curve(
    u < HOP.up
      ? [
          [0, -0.02, -0.1],
          [0.23, -0.27, 0],
          [HOP.up, 0, HOP_V * 0.6],
        ]
      : [
          [HOP.down, 0, -HOP_V * 0.6],
          [0.93, -0.25, 0],
          [HOP.period, -0.02, -0.1],
        ],
    u,
  );
  return { air: 0, dip, speed: 0 };
}

/** A body part's turn, shift and stretch, all against the resting model. */
class Frame {
  q = BONES.map(() => new Quaternion());
  move = BONES.map(() => new Vector3());
  face: Face = { closed: 0.3, frown: 0, blink: 0, focus: 0, brow: 0, star: 0 };
  /** Breath, as chest size. */
  breath = 1;
  /** Feet standing on something: solved so that they stay there. Null leaves the legs as posed. */
  feet: { x: number; y: number; z: number; pitch: number }[] | null = null;
  look = 1;
}
const qa = new Quaternion();
const va = new Vector3();
const vb = new Vector3();
const vc = new Vector3();

/** Turn a bone about the world's axes: x nods forward, y tips to its left, z turns to its left. */
function turn(f: Frame, bone: number, x = 0, y = 0, z = 0, pre = 0): void {
  nth(f.q, bone)
    .setFromAxisAngle(Y, z * RAD)
    .multiply(qa.setFromAxisAngle(X, x * RAD))
    .multiply(qa.setFromAxisAngle(Y, pre * RAD))
    .multiply(qa.setFromAxisAngle(Z, -y * RAD));
}
const lift = (f: Frame, bone: number, s: number, up: number, inward = 0, fwd = 0) => {
  turn(f, bone, -fwd, -s * up, -s * inward);
};
/** Slow drift that never repeats, so standing still never looks like a loop. */
const drift = (t: number, k: number) =>
  0.5 * Math.sin(t * 0.61 + k) + 0.3 * Math.sin(t * 1.07 + 2.3 * k) + 0.2 * Math.sin(t * 1.73 + k);

/** `t` is the time in this pose, `now` the time overall. */
function pose(f: Frame, name: Pose, t: number, now: number): void {
  const s = (hz: number, phase = 0) => Math.sin(TAU * (hz * t + phase));
  for (const q of f.q) q.identity();
  for (const m of f.move) m.set(0, 0, 0);
  Object.assign(f.face, { closed: 0.3, frown: 0, blink: 0, focus: 0, brow: 0, star: 0 });
  f.look = 1;
  f.feet = [0, 1].map(() => ({ x: 0, y: 0, z: 0, pitch: 0 }));
  const breath = Math.sin(TAU * now * (name === 'sleep' ? 0.2 : name === 'run' ? 1.6 : 0.3));
  f.breath = 1 + 0.014 * breath;
  const root = nth(f.move, ROOT);
  const hips = nth(f.move, HIPS);
  const tail = (z: number[], sway: number, hz: number) => {
    TAIL.forEach((b, i) => {
      turn(
        f,
        b,
        1.5 * Math.sin(TAU * (hz * now - 0.1 * i + 0.2)),
        0,
        (z[i] ?? 0) + sway * (0.5 + 0.25 * i) * Math.sin(TAU * (hz * now - 0.11 * i)),
      );
    });
  };
  const gills = (sway: number, hz: number) => {
    for (const { s: sg, gills: g } of SIDES)
      g.forEach((pair, i) => {
        const w = (d: number) => sway * Math.sin(TAU * (hz * now + 0.13 * i + d));
        turn(f, nth(pair, 0), 2 * w(0.1), sg * 3 * w(0));
        turn(f, nth(pair, 1), 3 * w(-0.08), sg * 5 * w(-0.14));
      });
  };
  const STAND = [-52, -34, -12, 6, 14];

  if (name === 'idle' || name === 'wave' || name === 'crouch' || name === 'yawn') {
    // Weight goes slowly from foot to foot; the spine and head lean back over it.
    const w = drift(now, 0);
    tail(STAND, 7, 0.33);
    gills(1, 0.33);
    hips.set(0.085 * w, -0.035 - 0.02 * Math.abs(w) + 0.012 * breath, 0);
    turn(f, HIPS, 0, 1.6 * w, 2 * drift(now, 4));
    turn(f, SPINE, 0.8 * breath, -2.2 * w);
    turn(f, CHEST, -0.8 * breath, -1.2 * w);
    turn(f, HEAD, 1.6 * drift(now, 7), 2.4 * w + 1.5 * drift(now, 9), 4 * drift(now, 2));
    for (const { s: sg, arm, fore, hand } of SIDES) {
      const d = drift(now, 3 + sg);
      lift(f, arm, sg, -21 + 2 * breath + 1.5 * d, 3 * d, 4 * d);
      lift(f, fore, sg, -4 + 3 * d, 8);
      lift(f, hand, sg, 3 * d);
    }
  }
  if (name === 'wave') {
    const [, r] = SIDES;
    const beat = s(1.45);
    if (r !== undefined) {
      lift(f, r.arm, -1, 24 + 4 * s(1.45, -0.05), 34, 10);
      lift(f, r.fore, -1, 30 + 24 * beat, 10, 8);
      lift(f, r.hand, -1, 24 * s(1.45, -0.13));
    }
    hips.x += 0.07;
    turn(f, SPINE, 0, -3 + 1.2 * s(1.45, -0.05));
    turn(f, HEAD, 1.5 * s(0.72), 6 + 2 * s(1.45, -0.18), 3);
    f.face.closed = 0.06 + 0.06 * s(1.45);
  }
  if (name === 'crouch') {
    hips.y = -0.3;
    turn(f, SPINE, 9);
    turn(f, HEAD, -8);
    for (const { s: sg, arm, fore } of SIDES) {
      lift(f, arm, sg, -34, -10, -26);
      lift(f, fore, sg, -8);
    }
  }
  if (name === 'yawn') {
    const k = smooth(t, 0, 0.7);
    turn(f, SPINE, -5 * k);
    turn(f, HEAD, -11 * k, 5);
    for (const { s: sg, arm, fore } of SIDES) {
      lift(f, arm, sg, -10 + 40 * k + 1.5 * s(5) * k, 0, 0);
      lift(f, fore, sg, 34 * k, 10);
    }
    Object.assign(f.face, { closed: 0.5 - 0.5 * k, blink: 0.55 + 0.45 * k });
    f.look = 0.2;
  }
  if (name === 'cheer') {
    const { air, dip, speed } = hop(t);
    const up = clamp(air / HOP.high);
    root.y = air;
    hips.y = dip - 0.02;
    tail(STAND, 9, 0.9);
    gills(1.4, 0.9);
    turn(f, SPINE, -28 * dip - 5 * up);
    turn(f, HEAD, 26 * dip - 5 * up, 5 * s(0.45), 5 * s(0.3));
    for (const { s: sg, arm, fore, hand } of SIDES) {
      lift(f, arm, sg, 38 + 62 * dip + 12 * up, 0, 10);
      lift(f, fore, sg, 14 + 26 * dip + 9 * s(2.2, 0.12 * sg));
      lift(f, hand, sg, 14 * s(2.2, 0.12 * sg - 0.12));
    }
    f.feet = [1, -1].map((sg) => ({
      x: 0.12 * sg * up,
      y: air + 0.16 * up,
      z: -0.12 * up,
      pitch: up > 0 ? 30 * smooth(up, 0, 0.5) * (0.65 + 0.35 * speed) : 0,
    }));
    Object.assign(f.face, { closed: 0, star: 1 });
  }
  if (name === 'run') {
    const hz = 1.75;
    root.y = 0.05 + 0.07 * Math.cos(TAU * (2 * hz * t - 0.44));
    turn(f, ROOT, 0, 0, -38);
    hips.y = -0.14 + 0.05 * Math.cos(TAU * (2 * hz * t - 0.44));
    turn(f, HIPS, 9, 3 * s(hz, 0.1), 9 * s(hz));
    turn(f, SPINE, 6, -2 * s(hz, 0.1), -9 * s(hz));
    turn(f, CHEST, 2, 0, -9 * s(hz, -0.04));
    turn(f, HEAD, -14 + 1.5 * s(2 * hz, 0.2), 2.5 * s(hz), 24 + 7 * s(hz, -0.04));
    tail([4, 4, 6, 6, 6], 15, hz);
    gills(0.8, hz);
    f.feet = SIDES.map(({ s: sg }) => {
      const u = (((hz * t + (sg > 0 ? 0 : 0.5)) % 1) + 1) % 1;
      const V = -0.88 / 0.4;
      const z = curve(
        [
          [0, 0.44, V],
          [0.4, -0.44, V],
          [0.7, 0.05, 2.6],
          [1, 0.44, V],
        ],
        u,
      );
      const swing = clamp((u - 0.4) / 0.6);
      return {
        x: -0.14 * sg,
        y: 0.5 * Math.sin(Math.PI * swing) ** 2 * (1.25 - 0.5 * swing),
        z,
        pitch: curve(
          [
            [0, -14, 60],
            [0.1, 0, 0],
            [0.26, 0, 40],
            [0.44, 48, 60],
            [0.75, 14, -160],
            [1, -14, 60],
          ],
          u,
        ),
      };
    });
    for (const { s: sg, arm, fore, hand } of SIDES) {
      const sw = Math.sin(TAU * (hz * t + 0.25)) * sg;
      turn(f, arm, 42 * sw + 4, sg * 34, -sg * 6);
      turn(f, fore, -58 - 14 * sw, 0, -sg * 36);
      turn(f, hand, -10 * Math.sin(TAU * (hz * t + 0.1)) * sg);
    }
    Object.assign(f.face, { closed: 0.1, focus: 0.15, brow: 1 });
    f.look = 0.3;
  }
  if (name === 'work') {
    // Bursts of typing with a look at the screen in between.
    const busy = smooth(Math.sin(t * 1.1 + 1.2) + 0.55 * Math.sin(t * 2.7), -0.7, -0.2);
    root.y = 0.48;
    turn(f, ROOT, 0, 0, 36);
    turn(f, SPINE, 7 + breath, 1.5 * drift(now, 1));
    turn(
      f,
      HEAD,
      6 + 3 * (1 - busy) * -1 + 1.4 * drift(now, 5),
      3 * drift(now, 8),
      -24 + 4 * drift(now, 6),
    );
    tail([22, 20, 14, 8, 4], 6, 0.4);
    gills(0.8, 0.33);
    f.feet = null;
    SIDES.forEach(({ s: sg, arm, fore, hand, thigh, shin, foot }, i) => {
      const tap =
        busy * Math.max(0, Math.sin(t * (17 + 2 * i) + 2.1 * i + 1.5 * Math.sin(t * 3.1)));
      lift(f, arm, sg, -20 + 1.5 * drift(now, 11 + i), 58);
      lift(f, fore, sg, 6 + 6 * tap, 34 + 4 * drift(now * 2, i));
      lift(f, hand, sg, 10 * tap);
      const kick = Math.sin(TAU * (0.45 * t + 0.5 * i));
      turn(f, thigh, -68, 0, sg * 10);
      turn(f, shin, 56 + 9 * kick);
      turn(f, foot, 6 + 7 * Math.sin(TAU * (0.45 * t + 0.5 * i - 0.12)));
    });
    Object.assign(f.face, { closed: 0, frown: 1, focus: 0.22, brow: 1 });
    f.look = 0.3;
  }
  if (name === 'sleep') {
    root.set(1.45, 0.7 + 0.02 * breath, -0.35);
    turn(f, ROOT, 0, 0, -80);
    turn(f, HIPS, 88);
    turn(f, SPINE, 1.2 * breath);
    turn(f, HEAD, -78 + 1.8 * breath, 16, 0, 62);
    nth(f.move, HEAD).set(0.3, 1.05, 0.55);
    (
      [
        [-100, -30],
        [-4, -52],
        [0, -46],
        [0, -30],
        [0, -14],
      ] satisfies [number, number][]
    ).forEach(([x, z], i) => {
      turn(f, nth(TAIL, i), x, 0, z + 2 * Math.sin(TAU * (0.2 * now - 0.1 * i)));
    });
    gills(0.5, 0.2);
    f.feet = null;
    for (const { s: sg, arm, fore, thigh, shin } of SIDES) {
      lift(f, arm, sg, 62, 14);
      lift(f, fore, sg, 16, 26);
      turn(f, thigh, -55, -sg * 42);
      turn(f, shin, 70);
    }
    Object.assign(f.face, { closed: 1, blink: 1 });
    f.breath = 1 + 0.03 * breath;
    f.look = 0;
  }
}

/** How a leftover offset fades: starts at the speed the body had, ends still. */
export function fade(x: number, v: number, t: number, d: number): number {
  if (t >= d) return 0;
  const u = t / d;
  const [u3, u4, u5] = [u ** 3, u ** 4, u ** 5];
  return x * (1 - 10 * u3 + 15 * u4 - 6 * u5) + v * d * (u - 6 * u3 + 8 * u4 - 3 * u5);
}
/** A one-number spring. */
export class Spring {
  v = 0;
  constructor(
    public x: number,
    private hz: number,
    private damp: number,
  ) {}
  step(to: number, dt: number): number {
    const w = TAU * this.hz;
    this.v += (w * w * (to - this.x) - 2 * this.damp * w * this.v) * dt;
    this.x += this.v * dt;
    return this.x;
  }
}
const log = (q: Quaternion, out: Vector3) => {
  const sg = q.w < 0 ? -1 : 1;
  const n = Math.hypot(q.x, q.y, q.z);
  const k = n < 1e-7 ? 2 : (2 * Math.atan2(n, Math.abs(q.w))) / n;
  return out.set(q.x, q.y, q.z).multiplyScalar(sg * k);
};
const exp = (v: Vector3, out: Quaternion) => {
  const a = v.length();
  return a < 1e-7 ? out.identity() : out.setFromAxisAngle(vc.copy(v).divideScalar(a), a);
};

/** Later parts take longer, so a move starts in the hips and runs out through head and hands. */
const LAG = BONES.map((n) =>
  /head|fore/.test(n) ? 1.16 : /hand|tail/.test(n) ? 1.3 : /chest|arm/.test(n) ? 1.06 : 0.92,
);
interface Swing {
  bone: number;
  tip: Vector3;
  hz: number;
  damp: number;
  max: number;
}
/** What is on set: 0 is away, 1 is fully there (springs run a little past, so things pop). */
export interface Stage {
  stool: number;
  laptop: number;
  glasses: number;
  bulb: number;
  cloud: number;
}
type Step = [pose: Pose, seconds: number, blend: number, hop: number];

export class Motion {
  readonly stage: Stage = { stool: 0, laptop: 0, glasses: 0, bulb: 0, cloud: 0 };
  readonly face: Face = { closed: 0.3, frown: 0, blink: 0, focus: 0, brow: 0, star: 0 };
  /** Feet and body over the floor, for the soft contact shadows. */
  readonly contact = [new Vector3(), new Vector3(), new Vector3()];
  now = 0;
  clip: Clip;
  pose: Pose;
  /** Time in this pose. */
  t = 0;
  /** Bent toward what is being typed. */
  listening = false;

  private frame = new Frame();
  private plan: Step[] = [];
  private left = Infinity;
  private blend = 0.001;
  private arc = 0;
  private off = BONES.map(() => ({
    q: new Vector3(),
    qv: new Vector3(),
    m: new Vector3(),
    mv: new Vector3(),
  }));
  /** What was shown in the last two steps, to know how fast each part is going. */
  private shown = BONES.map(() => ({ q: new Quaternion(), m: new Vector3() }));
  private before = BONES.map(() => ({ q: new Quaternion(), m: new Vector3() }));
  private rest = BONES.map(() => ({ p: new Vector3(), q: new Quaternion(), pq: new Quaternion() }));
  private parent: number[] = [];
  private world = BONES.map(() => ({ p: new Vector3(), q: new Quaternion() }));
  private swings: Swing[] = [];
  private tips: { p: Vector3; v: Vector3 }[] = [];
  private faces = Object.fromEntries(
    FACE.map((k) => [k, new Spring(k === 'closed' ? 0.3 : 0, 3.2, 0.95)]),
  ) as Record<keyof Face, Spring>;
  private props = Object.fromEntries(
    Object.keys(this.stage).map((k) => [k, new Spring(0, k === 'cloud' ? 1.9 : 2.7, 0.62)]),
  ) as Record<keyof Stage, Spring>;
  private squash = new Spring(0, 3.4, 0.4);
  private lookX = new Spring(0, 1.5, 0.85);
  private lookY = new Spring(0, 1.5, 0.85);
  private bend = new Spring(0, 1.6, 0.75);
  private lookTo = { x: 0, y: 0 };
  private nextBlink = 1.4;
  private blinkAt = -1;
  private bones: Object3D[];
  private spare = 0;
  private wasAir = 0;

  constructor(
    find: (name: string) => Object3D,
    clip: Clip = 'idle',
    private random = Math.random,
  ) {
    this.clip = clip;
    this.pose = clip;
    this.bones = BONES.map(find);
    this.bones.forEach((b, i) => {
      b.updateWorldMatrix(true, false);
      const r = nth(this.rest, i);
      b.matrixWorld.decompose(r.p, r.q, va);
      if (b.parent !== null) b.parent.matrixWorld.decompose(va, r.pq, vb);
      r.pq.invert();
      this.parent.push(b.parent === null ? -1 : this.bones.indexOf(b.parent));
    });
    const swing = (bone: number, to: number | Vector3, hz: number, damp: number, max: number) => {
      const p = this.restAt(bone);
      const tip = typeof to === 'number' ? this.restAt(to).clone().sub(p) : to;
      this.swings.push({ bone, tip, hz, damp, max: max * RAD });
      this.tips.push({ p: new Vector3(), v: new Vector3() });
    };
    swing(HEAD, new Vector3(0, 1.6, 0), 3.4, 0.42, 9);
    TAIL.forEach((b, i) => {
      swing(b, i < 4 ? nth(TAIL, i + 1) : new Vector3(0, 0.05, -0.4), 2.5 - 0.2 * i, 0.42, 26);
    });
    for (const { gills } of SIDES)
      gills.forEach((pair, i) => {
        const [a, b] = [nth(pair, 0), nth(pair, 1)];
        const half = this.restAt(b).clone().sub(this.restAt(a));
        swing(a, b, 2.9 - 0.25 * i, 0.3, 20);
        swing(b, half, 2.3 - 0.2 * i, 0.24, 34);
      });
    this.settle();
  }
  private restAt(i: number): Vector3 {
    return nth(this.rest, i).p;
  }

  /** Asks for another pose; the way there is planned from whatever it is doing now. */
  play(clip: Clip): void {
    if (clip === this.clip) return;
    const from = this.pose;
    this.clip = clip;
    const seated = from === 'work' || from === 'sleep';
    if (clip === 'work')
      this.plan = seated
        ? [['work', Infinity, 0.9, 0.7]]
        : [
            ['crouch', 0.2, 0.24, 0],
            ['work', Infinity, 0.62, 0.95],
          ];
    else if (clip === 'sleep')
      this.plan = [
        ...((from === 'work' ? [['crouch', 0.3, 0.55, 0.6]] : []) as Step[]),
        ['yawn', 1.5, 0.55, 0],
        ['crouch', 0.24, 0.32, 0],
        ['sleep', Infinity, 0.95, 0.75],
      ];
    else if (seated)
      this.plan = [
        ['crouch', 0.5, 0.56, 0.6],
        [clip, Infinity, 0.42, 0],
      ];
    else if (clip === 'cheer') this.plan = [['cheer', Infinity, 0.24, 0]];
    else this.plan = [[clip, Infinity, from === 'cheer' ? 0.5 : clip === 'run' ? 0.42 : 0.55, 0]];
    this.left = 0;
  }
  /** Where the pointer is, from -1 to 1 each way. */
  look(x: number, y: number): void {
    this.lookTo = { x: clamp(x, -1, 1), y: clamp(y, -1, 1) };
  }

  private enter([name, seconds, blend, arc]: Step): void {
    const h = 1 / 120;
    this.pose = name;
    this.t = 0;
    this.left = seconds;
    this.blend = blend;
    this.arc = arc;
    const f = this.frame;
    // The new pose's own speed, so that only the difference has to fade.
    pose(f, name, h, this.now + h);
    this.solveFeet();
    const ahead = f.q.map((q, i) => ({ q: q.clone(), m: nth(f.move, i).clone() }));
    pose(f, name, 0, this.now);
    this.solveFeet();
    this.off.forEach((o, i) => {
      const a = nth(this.shown, i);
      const b = nth(this.before, i);
      const to = nth(f.q, i);
      log(qa.copy(a.q).multiply(q1.copy(to).invert()), o.q);
      log(qa.copy(a.q).multiply(q1.copy(b.q).invert()), o.qv);
      o.qv.sub(log(qa.copy(nth(ahead, i).q).multiply(q1.copy(to).invert()), va));
      o.qv.divideScalar(h).clampLength(0, 18);
      o.m.copy(a.m).sub(nth(f.move, i));
      o.mv.copy(a.m).sub(b.m).sub(nth(ahead, i).m).add(nth(f.move, i));
      o.mv.divideScalar(h);
      // Pushing off takes a moment too.
      if (i === ROOT) o.mv.y -= (4 * arc) / blend;
      o.mv.clampLength(0, 9);
    });
  }

  /** Bends each leg so the foot lands exactly where the pose wants it. */
  private solveFeet(): void {
    const f = this.frame;
    if (f.feet === null) return;
    const qr = nth(f.q, ROOT);
    const qh = q2.copy(qr).multiply(nth(f.q, HIPS));
    const root = nth(f.move, ROOT);
    const hipsAt = this.restAt(HIPS)
      .clone()
      .sub(this.restAt(ROOT))
      .add(nth(f.move, HIPS))
      .applyQuaternion(qr)
      .add(root)
      .add(this.restAt(ROOT));
    SIDES.forEach(({ thigh, shin, foot }, i) => {
      const want = f.feet?.[i];
      if (want === undefined) return;
      const [H, K, A] = [this.restAt(thigh), this.restAt(shin), this.restAt(foot)];
      const hip = H.clone().sub(this.restAt(HIPS)).applyQuaternion(qh).add(hipsAt);
      const ankle = A.clone()
        .add(va.set(want.x, 0, want.z))
        .applyQuaternion(qr)
        .add(vb.set(root.x, want.y, root.z));
      const [l1, l2] = [H.distanceTo(K), K.distanceTo(A)];
      const line = ankle.sub(hip);
      const d = clamp(line.length(), 0.2, (l1 + l2) * 0.998);
      line.normalize();
      const pole = Z.clone()
        .applyQuaternion(qh)
        .addScaledVector(line, -Z.clone().applyQuaternion(qh).dot(line))
        .normalize();
      const c = clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
      const knee = line
        .clone()
        .multiplyScalar(l1 * c)
        .addScaledVector(pole, l1 * Math.sqrt(1 - c * c));
      const end = line.multiplyScalar(d).sub(knee);
      // Rest direction to wanted direction, from the hips' own turn so the leg does not twist.
      const aim = (rest: Vector3, dir: Vector3) =>
        new Quaternion()
          .setFromUnitVectors(rest.applyQuaternion(qh).normalize(), dir.normalize())
          .multiply(qh);
      const upper = aim(K.clone().sub(H), knee);
      const lower = aim(A.clone().sub(K), end);
      const sole = q1.copy(qr).multiply(qa.setFromAxisAngle(X, want.pitch * RAD));
      nth(f.q, thigh).copy(qh).invert().multiply(upper);
      nth(f.q, shin).copy(upper).invert().multiply(lower);
      nth(f.q, foot).copy(lower).invert().multiply(sole);
    });
  }

  /** Moves on by `dt` seconds, in small even steps so that springs act the same at any frame rate. */
  update(dt: number): void {
    this.spare += Math.min(dt, 0.1);
    while (this.spare >= 1 / 120) {
      this.spare -= 1 / 120;
      this.tick(1 / 120);
    }
    this.write();
  }
  /** Straight into the pose, at rest: the first picture. */
  settle(): void {
    this.blend = 0.001;
    this.swings.forEach((_, i) => nth(this.tips, i).p.set(0, 0, 0));
    for (let i = 0; i < 240; i++) this.tick(1 / 120, i === 0);
    this.write();
  }

  private tick(dt: number, first = false): void {
    this.now += dt;
    this.t += dt;
    this.left -= dt;
    // Never leave a hop in mid-air: finish it, then change.
    const flying = this.pose === 'cheer' && this.wasAir > 0;
    if (this.left <= 0 && !flying) {
      const step = this.plan.shift();
      if (step !== undefined) {
        this.enter(step);
        this.t = dt;
      }
    }
    const f = this.frame;
    pose(f, this.pose, this.t, this.now);
    const calm = f.look;
    const [lx, ly] = [this.lookX.step(this.lookTo.x, dt), this.lookY.step(this.lookTo.y, dt)];
    const bend = this.bend.step(this.listening ? 1 : 0, dt);
    const add = (bone: number, x: number, y: number, z: number) => {
      const q = nth(f.q, bone);
      q.premultiply(qa.setFromAxisAngle(X, x * RAD * calm))
        .premultiply(q1.setFromAxisAngle(Z, -y * RAD * calm))
        .premultiply(q1.setFromAxisAngle(Y, z * RAD * calm));
    };
    add(CHEST, 2 * ly + 3 * bend, 2 * lx, 8 * lx);
    add(HEAD, 11 * ly + 5 * bend, 3 * lx + 7 * bend, 25 * lx);
    nth(f.move, HIPS).x += 0.06 * lx * calm;
    this.solveFeet();

    // Leftovers of the last pose fade out over the new one, and a jump arcs over the way.
    const air =
      this.arc > 0 && this.t < this.blend
        ? 4 * this.arc * (this.t / this.blend) * (1 - this.t / this.blend)
        : 0;
    this.shown.forEach((a, i) => {
      const b = nth(this.before, i);
      const o = nth(this.off, i);
      const d = this.blend * (LAG[i] as number);
      b.q.copy(a.q);
      b.m.copy(a.m);
      a.q.copy(nth(f.q, i));
      a.m.copy(nth(f.move, i));
      if (this.t < d) {
        va.set(
          fade(o.q.x, o.qv.x, this.t, d),
          fade(o.q.y, o.qv.y, this.t, d),
          fade(o.q.z, o.qv.z, this.t, d),
        );
        a.q.premultiply(exp(va, qa));
        a.m.x += fade(o.m.x, o.mv.x, this.t, d);
        a.m.y += fade(o.m.y, o.mv.y, this.t, d);
        a.m.z += fade(o.m.z, o.mv.z, this.t, d);
      }
      if (i === ROOT) a.m.y += air;
    });
    const height = this.pose === 'cheer' ? hop(this.t).air : air;
    if (this.wasAir > 0 && height === 0) this.squash.v -= 1.15;
    this.wasAir = height;
    this.squash.step(clamp(nth(f.move, HIPS).y * 0.22 + (height > 0 ? 0.03 : 0), -0.07, 0.04), dt);
    this.swing(dt, first);
    this.act(dt);
  }

  /** Works out where every bone is, letting head, tail and gills trail behind on springs. */
  private swing(dt: number, first: boolean): void {
    this.world.forEach((w, i) => {
      const { p } = nth(this.rest, i);
      const a = nth(this.shown, i);
      const up = nth(this.parent, i);
      const from = this.world[up];
      if (from === undefined) {
        w.p.copy(p).add(a.m);
        w.q.copy(a.q);
      } else {
        w.p.copy(p).sub(this.restAt(up)).add(a.m).applyQuaternion(from.q).add(from.p);
        w.q.copy(from.q).multiply(a.q);
      }
      const s = this.swings.findIndex((x) => x.bone === i);
      if (s < 0) return;
      const { tip, hz, damp, max } = nth(this.swings, s);
      const body = nth(this.tips, s);
      const goal = va.copy(tip).applyQuaternion(w.q);
      if (first) {
        body.p.copy(goal).add(w.p);
        body.v.set(0, 0, 0);
        return;
      }
      const o = TAU * hz;
      const pull = vb
        .copy(goal)
        .add(w.p)
        .sub(body.p)
        .multiplyScalar(o * o)
        .addScaledVector(body.v, -2 * damp * o);
      body.v.addScaledVector(pull, dt);
      body.p.addScaledVector(body.v, dt);
      const dir = vb.copy(body.p).sub(w.p).normalize();
      const len = goal.length();
      goal.normalize();
      const q = qa.setFromUnitVectors(goal, dir);
      const angle = 2 * Math.acos(clamp(q.w, -1, 1));
      // A soft limit: the further it swings, the harder it is to go on.
      if (angle > 1e-5) q.slerp(q1.identity(), 1 - (max * Math.tanh(angle / max)) / angle);
      body.p.copy(goal.applyQuaternion(q)).multiplyScalar(len).add(w.p);
      w.q.premultiply(q);
    });
  }

  private act(dt: number): void {
    const f = this.frame;
    if (this.now > this.nextBlink) {
      this.blinkAt = this.now;
      this.nextBlink = this.now + (this.random() < 0.18 ? 0.3 : 2.2 + 3.2 * this.random());
    }
    const b = this.now - this.blinkAt;
    const lid =
      this.blinkAt < 0 || this.face.star > 0.3
        ? 0
        : b < 0.07
          ? smooth(b, 0, 0.07)
          : 1 - smooth(b, 0.1, 0.24);
    for (const k of FACE) this.face[k] = clamp(this.faces[k].step(f.face[k], dt));
    this.face.blink = Math.max(this.face.blink, lid);
    const { pose: p, t } = this;
    const on: Stage = {
      stool: p === 'work' && t > 0.16 ? 1 : 0,
      laptop: p === 'work' && t > 0.5 ? 1 : 0,
      glasses: p === 'work' && t > 0.62 ? 1 : 0,
      bulb: p === 'work' && t > 2 && (t - 2) % 5.2 < 2.3 ? 1 : 0,
      cloud: p === 'sleep' && t > 0.12 ? 1 : 0,
    };
    for (const k of Object.keys(on) as (keyof Stage)[])
      this.stage[k] = Math.max(0, this.props[k].step(on[k], dt));
    SIDES.forEach(({ foot }, i) => nth(this.contact, i).copy(nth(this.world, foot).p));
    nth(this.contact, 2).copy(nth(this.world, HIPS).p);
  }

  private write(): void {
    this.bones.forEach((bone, i) => {
      const r = nth(this.rest, i);
      const w = nth(this.world, i);
      const up = nth(this.parent, i);
      const from = this.world[up];
      // From turns about the world's axes to the bone's own.
      if (from === undefined) bone.quaternion.copy(r.pq).multiply(w.q).multiply(r.q);
      else
        bone.quaternion.copy(r.pq).multiply(qa.copy(from.q).invert()).multiply(w.q).multiply(r.q);
      va.copy(r.p).add(nth(this.shown, i).m);
      if (from === undefined) bone.position.copy(va);
      else bone.position.copy(va.sub(this.restAt(up)).applyQuaternion(r.pq));
    });
    const tall = 1 + this.squash.x;
    // The root bone lies along the floor, so its own axes are found from its resting turn.
    const wide = 1 / Math.sqrt(tall);
    const root = nth(this.bones, ROOT);
    const own = va.set(0, 1, 0).applyQuaternion(qa.copy(nth(this.rest, ROOT).q).invert());
    root.scale.set(
      Math.abs(own.x) > 0.7 ? tall : wide,
      Math.abs(own.y) > 0.7 ? tall : wide,
      Math.abs(own.z) > 0.7 ? tall : wide,
    );
    const { breath } = this.frame;
    nth(this.bones, CHEST).scale.set(breath, 1, breath);
    nth(this.bones, HEAD).scale.set(1 / breath, 1, 1 / breath);
  }

  /** Where a bone is and how it is turned, for tests and for things that hang on it. */
  bone(name: string): { p: Vector3; q: Quaternion } {
    return this.world[at(name)] as { p: Vector3; q: Quaternion };
  }
}
const q1 = new Quaternion();
const q2 = new Quaternion();
export const BONE_NAMES: readonly string[] = BONES;
