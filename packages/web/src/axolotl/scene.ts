import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { Motion, nth, smooth, type Clip } from './motion.js';

/** The part of the world the box shows, in model units: the same for every pose, so its size never changes. */
const VIEW = 7.7;
const MIDDLE = 3.2;
/** The picture reaches past its box on every side, so a jump or confetti is never cut off. */
export const SPILL = 1.5;

let model: Promise<THREE.Group> | undefined;
const load = () =>
  (model ??= new GLTFLoader()
    .loadAsync(new URL('./axolotl.glb', import.meta.url).href)
    .then((g) => g.scene));

const srgb = (hex: number) => new THREE.Color(hex);
const PASTEL = [0xf9a3b4, 0xfbc39b, 0xfbe9a0, 0xa9e5c8, 0x9ccbf2, 0xc3a2f0].map(srgb);

/** Soft, slightly see-through skin: light wraps past the edge of the shadow and turns warm there. */
function skin(m: THREE.MeshPhysicalMaterial, wrap: number, glow: number): void {
  m.onBeforeCompile = (s) => {
    s.fragmentShader = s.fragmentShader
      .replace(
        'void main() {',
        `float axoWrap( float d ) { return clamp( ( d + ${wrap.toFixed(2)} ) / ${(1 + wrap).toFixed(2)}, 0., 1. ); }\nvoid main() {`,
      )
      .replace(
        '#include <lights_physical_pars_fragment>',
        THREE.ShaderChunk.lights_physical_pars_fragment.replace(
          'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );',
          `float axoN = dot( geometryNormal, directLight.direction );
           vec3 axoSoft = mix( vec3( dotNL ), vec3( clamp( ( axoN + ${wrap.toFixed(2)} ) / ${(1 + wrap).toFixed(2)}, 0., 1. ) ), vec3( 1., .86, .8 ) );
           reflectedLight.directDiffuse += axoSoft * directLight.color * BRDF_Lambert( material.diffuseColor );`,
        ),
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n totalEmissiveRadiance += vColor.rgb * vColor.a * ${glow.toFixed(2)};`,
      );
  };
}

function look(name: string, old: THREE.MeshStandardMaterial): THREE.Material {
  const M = THREE.MeshPhysicalMaterial;
  if (name === 'Skin' || name === 'Lid') {
    const m = new M({
      vertexColors: true,
      roughness: 0.42,
      clearcoat: 0.3,
      clearcoatRoughness: 0.22,
      sheen: 0.12,
      sheenRoughness: 0.5,
      sheenColor: srgb(0xfff0e4),
    });
    if (name === 'Lid') m.side = THREE.DoubleSide;
    skin(m, 0.45, 1.1);
    return m;
  }
  if (name === 'Gill') {
    const m = new M({
      vertexColors: true,
      roughness: 0.34,
      clearcoat: 0.45,
      clearcoatRoughness: 0.18,
      side: THREE.DoubleSide,
    });
    skin(m, 0.6, 1.5);
    return m;
  }
  if (name === 'Eye')
    return new M({
      vertexColors: true,
      roughness: 0.12,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
      envMapIntensity: 0.55,
    });
  if (name === 'Catchlight')
    return new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
  if (name === 'Cloud')
    return new M({
      vertexColors: true,
      roughness: 0.95,
      sheen: 0.6,
      sheenColor: srgb(0xffffff),
      emissive: srgb(0xe9e4ff),
      emissiveIntensity: 0.12,
    });
  if (name === 'Lash') old.side = THREE.DoubleSide;
  if (name.startsWith('Lens')) {
    old.transparent = true;
    old.depthWrite = false;
  }
  return old;
}

/** A small room of soft boxes to reflect: a big key at the left, a dot beside it, pink and blue behind. */
function room(renderer: THREE.WebGLRenderer): THREE.Texture {
  const s = new THREE.Scene();
  s.background = new THREE.Color(0.62, 0.6, 0.64);
  const box = (x: number, y: number, z: number, size: number, c: THREE.Color, power: number) => {
    const m = new THREE.Mesh(
      new THREE.CircleGeometry(size, 40),
      new THREE.MeshBasicMaterial({ color: c.multiplyScalar(power), side: THREE.DoubleSide }),
    );
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    s.add(m);
  };
  box(-6, 7, 6, 3.2, new THREE.Color(1, 0.96, 0.92), 7);
  box(-8.4, 3.6, 5, 0.8, new THREE.Color(1, 1, 1), 9);
  box(9, 2, 5, 4, new THREE.Color(0.86, 0.92, 1), 1.5);
  box(-7, 4, -7, 3, new THREE.Color(1, 0.7, 0.82), 4);
  box(7, 4, -7, 3, new THREE.Color(0.7, 0.84, 1), 4);
  const p = new THREE.PMREMGenerator(renderer);
  const { texture } = p.fromScene(s, 0.02);
  p.dispose();
  return texture;
}

/** A round soft patch: under each foot, and the gills' glow. */
function patch(
  color: THREE.Color,
  blending: THREE.Blending,
  power = 1.6,
): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
  return new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending,
      uniforms: { c: { value: color }, a: { value: 0 }, p: { value: power } },
      vertexShader:
        'varying vec2 v; void main(){ v = uv * 2. - 1.; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1. ); }',
      fragmentShader:
        'varying vec2 v; uniform vec3 c; uniform float a, p; void main(){ float d = clamp( 1. - length( v ), 0., 1. ); gl_FragColor = vec4( c, a * pow( d, p ) ); }',
    }),
  );
}

interface Bit {
  o: THREE.Object3D;
  v: THREE.Vector3;
  spin: THREE.Vector3;
  age: number;
  life: number;
  size: number;
  kind: 'paper' | 'star' | 'drop' | 'zed' | 'streak';
}

export class AxolotlScene {
  readonly motion: Motion;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private parts = new Map<string, THREE.Object3D>();
  private morphs: { mesh: THREE.Mesh; names: Record<string, number> }[] = [];
  private shade: THREE.ShadowMaterial;
  private blobs = [0, 1, 2].map(() =>
    patch(new THREE.Color(0.16, 0.13, 0.17), THREE.NormalBlending),
  );
  private sun = new THREE.DirectionalLight(0xfff4ea, 2.5);
  private bits: Bit[] = [];
  private next = 0;
  private glasses = new THREE.Group();
  private sparkles: THREE.Object3D[] = [];
  private busy = 0;

  static async open(canvas: HTMLCanvasElement, clip: Clip): Promise<AxolotlScene> {
    const source = await load();
    return new AxolotlScene(canvas, clone(source), clip);
  }

  private renderer: THREE.WebGLRenderer;
  private constructor(canvas: HTMLCanvasElement, body: THREE.Object3D, clip: Clip) {
    const r = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'low-power',
    });
    this.renderer = r;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.06;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.VSMShadowMap;
    this.scene.environment = room(r);
    this.scene.environmentIntensity = 0.8;

    const far = 17.5;
    this.camera = new THREE.PerspectiveCamera(
      (2 * Math.atan((VIEW * SPILL) / 2 / far) * 180) / Math.PI,
      1,
      5,
      40,
    );
    this.camera.position.set(0, MIDDLE + 0.85, far);
    this.camera.lookAt(0, MIDDLE, 0);

    const { sun } = this;
    sun.position.set(-3.6, 12, 5.2);
    sun.target.position.set(0, 1.5, 0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    Object.assign(sun.shadow.camera, {
      left: -6.5,
      right: 6.5,
      top: 7,
      bottom: -7,
      near: 2,
      far: 24,
    });
    sun.shadow.radius = 11;
    sun.shadow.blurSamples = 14;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.05;
    const light = (c: number, power: number, x: number, y: number, z: number) => {
      const l = new THREE.DirectionalLight(c, power);
      l.position.set(x, y, z);
      this.scene.add(l);
    };
    light(0xffb8d0, 1.5, -6, 6, -7);
    light(0xb4d6ff, 1.5, 6.5, 5, -7);
    light(0xe6eeff, 0.35, 7, 3, 7);
    this.scene.add(sun, sun.target, new THREE.HemisphereLight(0xffffff, 0xfff1e6, 0.95));

    this.shade = new THREE.ShadowMaterial({ opacity: 0.3, color: 0x2b2230 });
    this.shade.onBeforeCompile = (s) => {
      s.vertexShader = s.vertexShader.replace(
        'void main() {',
        'varying vec3 axoAt;\nvoid main() {\n axoAt = position;',
      );
      s.fragmentShader = s.fragmentShader
        .replace('void main() {', 'varying vec3 axoAt;\nvoid main() {')
        .replace(
          '#include <tonemapping_fragment>',
          'gl_FragColor.a *= 1. - smoothstep( 3.4, 5.4, length( axoAt.xy * vec2( 1., 1.25 ) ) );\n#include <tonemapping_fragment>',
        );
    };
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), this.shade);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);
    this.blobs.forEach((b, i) => {
      b.rotation.x = -Math.PI / 2;
      b.position.y = 0.006 + 0.002 * i;
      b.renderOrder = 1;
      this.scene.add(b);
    });

    this.scene.add(body);
    body.updateWorldMatrix(true, true);
    const materials = new Map<string, THREE.Material>();
    body.traverse((o) => {
      this.parts.set(o.name, o);
      if (!(o instanceof THREE.Mesh)) return;
      const old = o.material as THREE.MeshStandardMaterial;
      const m = materials.get(old.name) ?? look(old.name, old);
      materials.set(old.name, m);
      o.material = m;
      o.frustumCulled = false;
      o.castShadow = !/Lens|Shine|Catch|Glass/.test(old.name);
      o.receiveShadow = /Skin|Gill|Cloud|Seat|Steel|Alu/.test(old.name);
      if (o.morphTargetDictionary !== undefined)
        this.morphs.push({ mesh: o as THREE.Mesh, names: o.morphTargetDictionary });
    });
    this.motion = new Motion((n) => this.part(n), clip);
    this.dress();
    this.draw();
  }

  private part(name: string): THREE.Object3D {
    const o = this.parts.get(name);
    if (o === undefined) throw new Error(`The axolotl model has no ${name}`);
    return o;
  }

  /** Hangs the glasses on the head, and puts away what is not on set. */
  private dress(): void {
    const head = this.part('head');
    const g = this.glasses;
    g.position.set(0, 4.25, 1.5);
    this.scene.add(g);
    for (const n of ['Glasses', 'Lenses']) {
      const o = this.part(n);
      o.position.set(0, -4.25, -1.5);
      g.add(o);
    }
    // Measured in the resting pose, then carried by the head.
    const rest = new THREE.Group();
    const [p, q] = [new THREE.Vector3(0, 2.95, -0.05), new THREE.Quaternion()];
    head.getWorldQuaternion(q);
    rest.quaternion.copy(this.motion.bone('head').q.clone().invert().multiply(q).invert());
    g.position.sub(p);
    rest.add(g);
    head.add(rest);
    for (const n of ['Star', 'Drop', 'Streak', 'Zed']) this.part(n).visible = false;
    for (const [x, y, z, s] of [
      [3.0, 3.2, 1.2, 0.75],
      [2.7, 2.65, 1.2, 0.5],
    ] as const) {
      const o = this.part('Star').clone();
      o.visible = true;
      o.position.set(x, y, z);
      o.userData.size = s;
      this.scene.add(o);
      this.sparkles.push(o);
    }
    this.part('Laptop').rotation.y = (40 * Math.PI) / 180;
    const side = new THREE.Vector3(0, 1.92, 1.95).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      (40 * Math.PI) / 180,
    );
    this.part('Laptop').position.copy(side);
    this.part('Bulb').position.set(3.15, 5.0, 0.6);
    this.part('Cloud').position.set(-0.35, 0.48, 0);
  }

  resize(size: number, ratio: number): void {
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(size * SPILL, size * SPILL, false);
    this.draw();
  }
  private throwBit(
    kind: Bit['kind'],
    p: THREE.Vector3,
    v: THREE.Vector3,
    life: number,
    size: number,
  ): void {
    const rnd = (k: number) => (Math.random() - 0.5) * k;
    let o: THREE.Object3D;
    if (kind === 'paper') {
      const m = new THREE.MeshStandardMaterial({
        color: PASTEL[this.next++ % PASTEL.length] ?? 0xffffff,
        roughness: 0.4,
        side: THREE.DoubleSide,
      });
      o = new THREE.Mesh(paper, m);
    } else
      o = this.part({ star: 'Star', drop: 'Drop', zed: 'Zed', streak: 'Streak' }[kind]).clone();
    if (kind === 'zed' && o instanceof THREE.Mesh) {
      const m = (o.material as THREE.MeshStandardMaterial).clone();
      const c = nth(PASTEL, nth([5, 4, 0], this.next++ % 3));
      m.color.copy(c);
      m.emissive.copy(c);
      o.material = m;
    }
    o.visible = true;
    o.position.copy(p);
    o.scale.setScalar(0.001);
    if (kind === 'paper') o.rotation.set(rnd(6), rnd(6), rnd(6));
    o.castShadow = kind === 'paper';
    this.scene.add(o);
    this.bits.push({
      o,
      v,
      spin: new THREE.Vector3(rnd(14), rnd(14), rnd(10)),
      age: 0,
      life,
      size,
      kind,
    });
  }
  private wasUp = false;
  private effects(dt: number): void {
    const { motion: m } = this;
    const rnd = (a: number, b: number) => a + (b - a) * Math.random();
    const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    this.busy -= dt;
    const up = m.pose === 'cheer' && m.bone('root').p.y > 0.05;
    if (up && !this.wasUp) {
      for (let i = 0; i < 22; i++) {
        const s = i % 2 === 0 ? 1 : -1;
        this.throwBit(
          'paper',
          V(s * rnd(1.5, 2.2), rnd(2.4, 3.4), rnd(-0.4, 1)),
          V(s * rnd(0.4, 3), rnd(5, 9), rnd(-1, 1)),
          rnd(1.6, 2.4),
          rnd(0.8, 1.25),
        );
      }
      for (const [x, y] of [
        [-2.7, 3.2],
        [3.1, 4.4],
        [1.2, 6.9],
        [-1.3, 6.8],
      ] as const)
        this.throwBit('star', V(x, y, -0.2), V(x * 0.12, 0.35, 0), rnd(0.8, 1.1), rnd(0.6, 1));
    }
    this.wasUp = up;
    if (m.pose === 'run' && m.t > 0.35 && this.busy <= 0) {
      this.busy = 0.15;
      if (this.next++ % 2 === 0)
        this.throwBit(
          'drop',
          V(0.4, 6, 0.5),
          V(rnd(1.4, 2.6), rnd(2, 3.4), 0),
          0.75,
          rnd(1.1, 1.5),
        );
      this.throwBit('streak', V(1.6, rnd(0.7, 4.8), -0.8), V(9, 0, 0), 0.34, 1);
    }
    if (m.pose === 'sleep' && m.t > 1.6 && this.busy <= 0) {
      this.busy = 1.35;
      this.throwBit('zed', V(1.0, 4.3, 0.9), V(0.32, 0.62, 0), 3.6, 0.8);
    }
    this.bits = this.bits.filter((b) => {
      b.age += dt;
      const k = b.age / b.life;
      if (k >= 1) {
        this.scene.remove(b.o);
        if (b.kind === 'paper' && b.o instanceof THREE.Mesh)
          (b.o.material as THREE.Material).dispose();
        return false;
      }
      if (b.kind === 'paper') {
        // Paper: quick to slow down, then it flutters.
        b.v.multiplyScalar(Math.exp(-2.6 * dt));
        b.v.y -= 9 * dt;
        b.v.x += 5 * Math.sin(b.age * 9 + b.spin.x) * dt;
        b.o.rotation.x += b.spin.x * dt;
        b.o.rotation.y += b.spin.y * dt;
      }
      if (b.kind === 'drop') {
        b.v.y -= 9 * dt;
        b.o.rotation.z = Math.atan2(b.v.y, b.v.x) - Math.PI / 2;
      }
      if (b.kind === 'zed') {
        b.o.rotation.z = 0.24 * Math.sin(b.age * 2.2);
        b.o.position.x += 0.25 * Math.cos(b.age * 2.2) * dt;
      }
      if (b.kind === 'star') b.o.rotation.y = 0.5 * Math.sin(b.age * 5);
      b.o.position.addScaledVector(b.v, dt);
      if (b.kind === 'paper' && b.o.position.y < 0.05) b.o.position.y = 0.05;
      const grow = b.kind === 'zed' ? 0.55 + 0.5 * k : 1;
      b.o.scale.setScalar(
        Math.max(0.001, b.size * grow * smooth(k, 0, 0.14) * (1 - smooth(k, 0.72, 1))),
      );
      return true;
    });
  }

  step(dt: number): void {
    this.motion.update(dt);
    this.effects(dt);
    this.draw();
  }

  private draw(): void {
    const { face, stage, contact, now } = this.motion;
    const v = face.blink * 4;
    for (const { mesh, names } of this.morphs) {
      const w = mesh.morphTargetInfluences;
      if (w === undefined) continue;
      const set = (k: string, x: number) => {
        const i = names[k];
        if (i !== undefined) w[i] = x;
      };
      set('closed', face.closed * (1 - face.frown));
      set('frown', face.frown);
      set('focus', face.focus * (1 - smooth(face.blink, 0, 0.3)));
      // The lid passes through four shapes, so that it slides over the eye.
      for (let i = 1; i <= 4; i++)
        set(`blink${String(i)}`, Math.max(0, i === 4 ? Math.min(1, v - 3) : 1 - Math.abs(v - i)));
    }
    const small = (o: THREE.Object3D, x: number) => {
      o.scale.setScalar(Math.max(x, 0.001));
      o.visible = x > 0.004;
    };
    for (const n of ['L', 'R']) {
      const open = 1 - smooth(face.blink, 0.3, 0.6);
      this.part(`star${n}`).scale.setScalar(
        Math.max(0.001, face.star * open * (1 + 0.09 * Math.sin(now * 9 + (n === 'L' ? 1 : 0)))),
      );
      this.part(`glint${n}`).scale.setScalar(Math.max(0.001, open * (1 - face.star)));
      this.part(`lash${n}`).scale.setScalar(Math.max(0.001, smooth(face.blink, 0.86, 1)));
      this.part(`brow${n}`).scale.setScalar(Math.max(0.001, face.brow));
    }
    const st = this.part('Stool');
    small(st, stage.stool);
    if (stage.stool > 0.004)
      st.scale.set(
        0.5 + 0.5 * stage.stool,
        Math.max(0.001, 0.61 * stage.stool),
        0.5 + 0.5 * stage.stool,
      );
    small(this.part('Laptop'), stage.laptop);
    small(this.part('Bulb'), stage.bulb * (1 + 0.03 * Math.sin(now * 7)));
    this.part('Bulb').position.y = 4.2 + 0.35 * stage.bulb + 0.05 * Math.sin(now * 2.2);
    const cl = this.part('Cloud');
    small(cl, stage.cloud);
    small(this.glasses, stage.glasses);
    this.glasses.rotation.x = -0.5 * (1 - Math.min(1, stage.glasses));
    this.sparkles.forEach((o, i) => {
      small(
        o,
        stage.laptop * (o.userData.size as number) * (0.8 + 0.3 * Math.sin(now * (3 + i) + 2 * i)),
      );
      o.rotation.y = 0.35 * Math.sin(now * 1.7 + i);
    });
    // Contact shadows tighten and darken as something nears the floor, and spread and fade as it leaves.
    const seated = Math.max(Math.min(1, stage.stool), Math.min(1, stage.cloud));
    contact.forEach((p, i) => {
      const b = nth(this.blobs, i);
      const h = Math.max(0, p.y - (i < 2 ? 0.27 : 0.95));
      const near = Math.exp(-2.4 * h);
      const wide = (i < 2 ? 0.62 : 1.5) * (1 + 0.55 * h);
      b.position.x = p.x;
      b.position.z = p.z + (i < 2 ? 0.15 : 0);
      b.scale.set(wide, wide * (i < 2 ? 1.1 : 0.8), 1);
      (b.material.uniforms.a as THREE.IUniform<number>).value =
        (i < 2 ? 0.5 : 0.28) * near * (1 - seated);
      if (i === 2 && seated > 0.02) {
        const cloud = stage.cloud > stage.stool;
        b.position.x = cloud ? 0.1 : 0.05;
        b.position.z = 0;
        b.scale
          .set(cloud ? 4.1 : 1.15, cloud ? 2.3 : 1.05, 1)
          .multiplyScalar(Math.max(0.01, seated));
        (b.material.uniforms.a as THREE.IUniform<number>).value = 0.5 * seated;
      }
    });
    this.renderer.render(this.scene, this.camera);
  }

  close(): void {
    this.scene.environment?.dispose();
    this.sun.shadow.map?.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
const paper = (() => {
  const g = new THREE.PlaneGeometry(0.19, 0.42, 1, 6);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) p.setZ(i, 0.05 * Math.sin(p.getY(i) * 9));
  g.computeVertexNormals();
  return g;
})();
