import { readFileSync } from 'node:fs';
import { Bone, Quaternion, Vector3, type Object3D } from 'three';
import { describe, expect, it } from 'vitest';
import { BONE_NAMES, curve, fade, Motion, type Clip } from '../src/axolotl/motion.js';

interface Node {
  name: string;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
}
/** The real model's bones, read from the file the app loads. */
function skeleton(): (name: string) => Object3D {
  const file = readFileSync(new URL('../src/axolotl/axolotl.glb', import.meta.url));
  const json = file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8');
  const { nodes } = JSON.parse(json) as { nodes: Node[] };
  const made = nodes.map((n) => {
    const b = new Bone();
    b.position.fromArray(n.translation ?? [0, 0, 0]);
    b.quaternion.fromArray(n.rotation ?? [0, 0, 0, 1]);
    return b;
  });
  nodes.forEach((n, i) => n.children?.forEach((c) => made[i]?.add(made[c] ?? new Bone())));
  // The loader drops dots from names.
  const byName = new Map(nodes.map((n, i) => [n.name.replaceAll('.', ''), made[i]]));
  return (name) => {
    const b = byName.get(name);
    if (b === undefined) throw new Error(`no bone ${name}`);
    return b;
  };
}
const CLIPS: Clip[] = ['idle', 'wave', 'cheer', 'work', 'run', 'sleep'];
const DT = 1 / 120;
const SHOWN = ['head', 'chest', 'hips', 'handL', 'handR', 'footL', 'footR', 'tail5', 'gill12L'];
const make = (clip: Clip) => {
  const find = skeleton();
  return { find, m: new Motion(find, clip, () => 0.5) };
};
/** The biggest sudden change of speed, and the fastest any part goes, over `seconds`. */
function watch(m: Motion, seconds: number) {
  const last = SHOWN.map((n) => m.bone(n).p.clone());
  const speed = SHOWN.map((): Vector3 | null => null);
  let [jerk, fastest, where] = [0, 0, ''];
  for (let i = 0; i < seconds / DT; i++) {
    m.update(DT + 1e-9);
    SHOWN.forEach((n, k) => {
      const { p } = m.bone(n);
      const v = p
        .clone()
        .sub(last[k] ?? p)
        .divideScalar(DT);
      const before = speed[k];
      if (before) {
        const change = v.distanceTo(before);
        if (change > jerk) [jerk, where] = [change, `${n} in ${m.pose} at ${m.t.toFixed(2)}`];
      }
      fastest = Math.max(fastest, v.length());
      speed[k] = v;
      last[k]?.copy(p);
    });
  }
  return { jerk, fastest, where };
}

describe('the axolotl moves like one body', () => {
  it('goes from any pose to any other with no jump, even when interrupted', () => {
    const worst: [number, string][] = [];
    for (const from of CLIPS)
      for (const to of CLIPS) {
        if (from === to) continue;
        for (const wait of [0.1, 0.45, 2.6]) {
          const { m } = make('idle');
          m.play(from);
          watch(m, wait);
          m.play(to);
          const { jerk, fastest, where } = watch(m, 3.6);
          worst.push([jerk, `${from} to ${to} after ${String(wait)}: ${where}`]);
          expect(fastest, `${from} to ${to}`).toBeLessThan(26);
          expect(m.clip).toBe(to);
          expect(m.pose).toBe(to);
        }
      }
    worst.sort((a, b) => b[0] - a[0]);
    // A cut between two pictures would be a change of speed in the hundreds.
    expect(worst[0]?.[0], worst[0]?.[1]).toBeLessThan(7.5);
  }, 60_000);

  it('keeps one size in every pose', () => {
    for (const clip of CLIPS) {
      const { m, find } = make('idle');
      const head = find('head');
      const across = () => {
        find('root').updateWorldMatrix(true, true);
        return find('gill12L')
          .getWorldPosition(new Vector3())
          .distanceTo(find('gill12R').getWorldPosition(new Vector3()));
      };
      const before = head.position.length();
      m.play(clip);
      let [small, big] = [9, 0];
      for (let t = 0; t < 6; t += DT) {
        m.update(DT + 1e-9);
        const { x, y, z } = find('root').scale;
        [small, big] = [Math.min(small, x, y, z), Math.max(big, x, y, z)];
      }
      // Only the squash of a landing, never a different scale.
      expect(small, clip).toBeGreaterThan(0.85);
      expect(big, clip).toBeLessThan(1.12);
      expect(across(), clip).toBeGreaterThan(3);
      expect(before).toBeGreaterThan(0);
    }
  });

  it('stands on planted feet, and only leaves the floor to jump or run', () => {
    for (const clip of ['idle', 'wave'] as const) {
      const { m } = make(clip);
      const at = m.bone('footL').p.clone();
      let slid = 0;
      for (let t = 0; t < 8; t += DT) {
        m.update(DT + 1e-9);
        slid = Math.max(slid, m.bone('footL').p.distanceTo(at));
      }
      expect(slid, clip).toBeLessThan(0.03);
    }
    const { m } = make('idle');
    m.play('cheer');
    const heights: number[] = [];
    for (let t = 0; t < 4; t += DT) {
      m.update(DT + 1e-9);
      heights.push(m.contact[0]?.y ?? 0);
    }
    expect(Math.max(...heights)).toBeGreaterThan(0.9);
    expect(Math.min(...heights)).toBeGreaterThan(0.2);
  });

  it('finishes a hop before it does anything else', () => {
    const { m } = make('idle');
    m.play('cheer');
    while ((m.contact[0]?.y ?? 0) < 0.8) m.update(DT + 1e-9);
    m.play('idle');
    m.update(DT + 1e-9);
    expect(m.pose).toBe('cheer');
    watch(m, 1);
    expect(m.pose).toBe('idle');
  });

  it('turns its head to the pointer, blinks, and brings its things', () => {
    const { m } = make('idle');
    const facing = () => new Vector3(0, 0, 1).applyQuaternion(m.bone('head').q).x;
    m.look(1, 0);
    watch(m, 2);
    const right = facing();
    m.look(-1, 0);
    m.listening = true;
    watch(m, 2);
    expect(right).toBeGreaterThan(0.3);
    expect(facing()).toBeLessThan(-0.2);
    m.play('work');
    watch(m, 4);
    expect(m.stage.laptop).toBeCloseTo(1, 1);
    expect(m.stage.bulb).toBeCloseTo(1, 1);
    m.play('sleep');
    watch(m, 5);
    expect(m.stage.laptop).toBeLessThan(0.05);
    expect(m.stage.cloud).toBeCloseTo(1, 1);
    expect(m.face.blink).toBeCloseTo(1, 2);
    let most = 0;
    m.play('idle');
    for (let t = 0; t < 1; t += DT) m.update(DT + 1e-9);
    for (let t = 0; t < 8; t += DT) {
      m.update(DT + 1e-9);
      most = Math.max(most, m.face.blink);
    }
    expect(most).toBeGreaterThan(0.95);
  });

  it('writes sound turns to every bone', () => {
    const { m, find } = make('run');
    watch(m, 1);
    for (const n of BONE_NAMES) expect(find(n).quaternion.length()).toBeCloseTo(1, 5);
    expect(new Quaternion().angleTo(find('head').quaternion)).toBeLessThan(Math.PI);
    expect(curve([[0, 0, 0], [1, 2, 0]], 0.5)).toBeCloseTo(1); // prettier-ignore
    expect([fade(3, 0, 0, 1), fade(3, 5, 1, 1)]).toEqual([3, 0]);
  });
});
