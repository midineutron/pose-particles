/**
 * TSL compute kernels and the sprite material for the particle sim.
 *
 * Determinism: every random draw is hash(seed salt, particle index[, frame
 * index]); each invocation reads shared uniforms and writes only its own
 * particle (no atomics, no cross-particle writes), so results do not depend
 * on dispatch order.
 */
import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, abs, clamp, dot, exp, float, floor, fract, hash, instanceIndex, instancedArray, int, ivec2, length, max, min, mix,
  mx_noise_float, select, uint, uniform, uniformArray, uv, vec2, vec3, vec4, vertexStage,
} from 'three/tsl';
import { BONE_COUNT } from './skeleton';
import { MAX_CANDIDATES } from './homes';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;

// Hash stream salts (distinct odd constants, mixed with the seed on the CPU).
const K_INDEX = 0x9e3779b1;
const K_FRAME = 0x85ebca6b;
const ONE_MINUS = 0.99999994;

/** All per-frame uniforms written by the sim on the CPU. */
export function createUniforms() {
  return {
    seedSalt: uniform(0, 'uint'),
    frame: uniform(0, 'uint'),
    dt: uniform(1 / 60),
    aspect: uniform(16 / 9),
    presence: uniform(0),
    spring: uniform(0),
    dampHome: uniform(1),
    dampFree: uniform(1),
    noiseAmp: uniform(0),
    noiseScale: uniform(1),
    noiseOffset: uniform(new THREE.Vector3()),
    midBoost: uniform(1),
    lowPush: uniform(0),
    highJitter: uniform(0),
    onsetKick: uniform(0),
    ejectThreshold: uniform(1),
    ejectRate: uniform(0),
    ejectGain: uniform(0),
    ejectSpread: uniform(0),
    ejectLife: uniform(0),
    // Rebind
    resample: uniform(0),
    hasMask: uniform(0),
    candCount: uniform(0, 'uint'),
    cellUv: uniform(new THREE.Vector2(1, 1)),
    grid: uniform(new THREE.Vector2(1, 1)),
    /** world = (uv - 0.5) * (sx, -sy). */
    imgScale: uniform(new THREE.Vector2(2, 2)),
    capsuleRadius: uniform(0.04),
    // Look
    sizeWorld: uniform(0.01),
    sizeVariation: uniform(0.5),
    alpha: uniform(0.3),
    hue: uniform(0.6),
    hueSpread: uniform(0.1),
    saturation: uniform(0.7),
    brightness: uniform(1),
    speedHue: uniform(0),
  };
}
export type SimUniforms = ReturnType<typeof createUniforms>;

export function createBoneUniforms() {
  return {
    bones: uniformArray(Array.from({ length: BONE_COUNT }, () => new THREE.Vector4()), 'vec4'),
    boneVel: uniformArray(Array.from({ length: BONE_COUNT }, () => new THREE.Vector4()), 'vec4'),
    boneVis: uniformArray(new Array<number>(BONE_COUNT).fill(0), 'float'),
  };
}
export type BoneUniforms = ReturnType<typeof createBoneUniforms>;

export interface Kernels {
  init: THREE.ComputeNode;
  rebind: THREE.ComputeNode;
  step: THREE.ComputeNode;
  material: THREE.SpriteNodeMaterial;
  candidates: N;
  maskNode: THREE.TextureNode;
  buffers: N[];
}

export function buildKernels(count: number, u: SimUniforms, b: BoneUniforms, maskTexture: THREE.Texture, textureFn: (t: THREE.Texture) => THREE.TextureNode): Kernels {
  const pos = instancedArray(count, 'vec2');
  const vel = instancedArray(count, 'vec2');
  /** (boneId, t along bone, offset along, offset perpendicular), offsets in world units. */
  const bind = instancedArray(count, 'vec4');
  /** (detach seconds remaining, hasHome 0/1). */
  const aux = instancedArray(count, 'vec2');
  const cand = instancedArray(MAX_CANDIDATES, 'uint');
  const maskNode = textureFn(maskTexture);

  const idx: N = instanceIndex;
  const keyStatic = (stream: number): N => idx.mul(uint(K_INDEX)).add(u.seedSalt).add(uint(Math.imul(stream, 0x632be5ab) >>> 0));
  const keyFrame = (stream: number): N => keyStatic(stream).add((u.frame as N).mul(uint(K_FRAME)));
  const rand = (key: N): N => min(hash(key), float(ONE_MINUS));

  const safeDir = Fn(([ab]: N[]) => {
    const l = length(ab);
    return select(l.greaterThan(1e-6), ab.div(max(l, 1e-6)), vec2(1, 0));
  });

  /** Home position from a binding and the current bones. */
  const homeOf = Fn(([bd]: N[]) => {
    const e: N = b.bones.element(int(bd.x));
    const d = safeDir(e.zw.sub(e.xy));
    const n = vec2(d.y.negate(), d.x);
    return mix(e.xy, e.zw, bd.y).add(d.mul(bd.z)).add(n.mul(bd.w));
  });

  const worldToUv = (p: N): N => vec2(p.x.div(u.imgScale.x).add(0.5), float(0.5).sub(p.y.div(u.imgScale.y)));
  const uvToWorld = (q: N): N => vec2(q.x.sub(0.5).mul(u.imgScale.x), float(0.5).sub(q.y).mul(u.imgScale.y));

  const init = Fn(() => {
    pos.element(idx).assign(vec2(rand(keyStatic(1)), rand(keyStatic(2))).mul(2).sub(1).mul(vec2(u.aspect, 1)));
    vel.element(idx).assign(vec2(0, 0));
    bind.element(idx).assign(vec4(0, 0, 0, 0));
    aux.element(idx).assign(vec2(0, 0));
  })().compute(count);

  const rebind = Fn(() => {
    const bd: N = bind.element(idx);
    const ax: N = aux.element(idx);
    const hasHome = ax.y.greaterThan(0.5);
    const huv = worldToUv(homeOf(bd));
    const inside = huv.x.greaterThanEqual(0).and(huv.x.lessThan(1)).and(huv.y.greaterThanEqual(0)).and(huv.y.lessThan(1));
    const cell = ivec2(clamp(floor(huv.mul(u.grid)), vec2(0, 0), u.grid.sub(1)));
    const m = (maskNode as N).load(cell).r;
    const inMask = u.hasMask.lessThan(0.5).or(inside.and(m.greaterThan(0.5)));
    const need = hasHome.not().or(inMask.not()).or(rand(keyFrame(3)).lessThan(u.resample));
    If(need, () => {
      const nb = vec4(0, 0, 0, 0).toVar();
      If(u.candCount.greaterThan(uint(0)), () => {
        const ci = min(uint(floor(rand(keyFrame(4)).mul(float(u.candCount)))) as N, (u.candCount as N).sub(1));
        const c: N = cand.element(ci);
        const cxy = vec2(float(c.bitAnd(uint(0xffff))), float(c.shiftRight(uint(16))));
        const p = uvToWorld(cxy.add(vec2(rand(keyFrame(5)), rand(keyFrame(6)))).mul(u.cellUv)).toVar();
        const best = float(1e9).toVar();
        const bi = int(0).toVar();
        const bt = float(0).toVar();
        Loop(BONE_COUNT, ({ i }: N) => {
          const e: N = b.bones.element(i);
          const ab = e.zw.sub(e.xy);
          const t = clamp(dot(p.sub(e.xy), ab).div(max(dot(ab, ab), 1e-10)), 0, 1);
          const dist = length(p.sub(e.xy.add(ab.mul(t)))).add(select((b.boneVis.element(i) as N).lessThan(0.3), float(100), float(0)));
          If(dist.lessThan(best), () => {
            best.assign(dist);
            bi.assign(i);
            bt.assign(t);
          });
        });
        const e: N = b.bones.element(bi);
        const d = safeDir(e.zw.sub(e.xy));
        const n = vec2(d.y.negate(), d.x);
        const off = p.sub(mix(e.xy, e.zw, bt));
        nb.assign(vec4(float(bi), bt, dot(off, d), dot(off, n)));
      }).Else(() => {
        // No mask: sample bone capsules directly (also the basis for the later capsule blend).
        const bone = min(floor(rand(keyFrame(4)).mul(BONE_COUNT)), float(BONE_COUNT - 1));
        const r = rand(keyFrame(6)).mul(2).sub(1);
        nb.assign(vec4(bone, rand(keyFrame(5)), 0, r.mul(abs(r).sqrt()).mul(u.capsuleRadius)));
      });
      bd.assign(nb);
      If(hasHome.not(), () => {
        // First home: appear in place rather than flying in from the init scatter.
        pos.element(idx).assign(homeOf(nb));
        vel.element(idx).assign(vec2(0, 0));
        ax.y.assign(1);
      });
    });
  })().compute(count);

  const psi = (q: N): N => mx_noise_float(vec3(q.x, q.y, u.noiseOffset.z));
  const curl = Fn(([p]: N[]) => {
    const q = p.mul(u.noiseScale).add(u.noiseOffset.xy);
    const eps = 0.05;
    const dx = psi(q.add(vec2(eps, 0))).sub(psi(q.sub(vec2(eps, 0))));
    const dy = psi(q.add(vec2(0, eps))).sub(psi(q.sub(vec2(0, eps))));
    return vec2(dy, dx.negate()).div(2 * eps);
  });

  const step = Fn(() => {
    const p: N = pos.element(idx);
    const v: N = vel.element(idx);
    const bd: N = bind.element(idx);
    const ax: N = aux.element(idx);
    const has = ax.y;
    const r0 = rand(keyStatic(7));
    const e: N = b.bones.element(int(bd.x));
    const ev: N = b.boneVel.element(int(bd.x));
    const d = safeDir(e.zw.sub(e.xy));
    const n = vec2(d.y.negate(), d.x);
    const home = homeOf(bd);
    const boneV = mix(ev.xy, ev.zw, bd.y);
    // Outward direction: away from the bone axis on the particle's side.
    const side = select(abs(bd.w).greaterThan(1e-5), bd.w.sign(), select(r0.greaterThan(0.5), float(1), float(-1)));
    const outward = n.mul(side);
    const jitter = vec2(rand(keyFrame(8)), rand(keyFrame(9))).sub(0.5).mul(u.highJitter);
    const target = home.add(outward.mul(u.lowPush.mul(r0.add(0.5)))).add(jitter);

    const detached = ax.x.greaterThan(0);
    const k = u.spring.mul(u.presence).mul(has).mul(select(detached, float(0.05), float(1)));
    const acc = target.sub(p).mul(k).toVar();
    acc.addAssign(curl(p).mul(u.noiseAmp.mul(u.midBoost)));
    acc.addAssign(outward.mul(u.onsetKick.mul(r0.add(0.5)).mul(has).mul(u.presence)));

    // Joint-velocity ejection: a Poisson draw per frame, rate grows with bone speed over threshold.
    const speed = length(boneV);
    const prob = float(1).sub(exp(max(speed.sub(u.ejectThreshold), 0).mul(u.ejectRate).mul(u.dt).negate()));
    If(detached.not().and(has.greaterThan(0.5)).and(rand(keyFrame(10)).lessThan(prob.mul(u.presence))), () => {
      const spread = vec2(rand(keyFrame(11)), rand(keyFrame(12))).sub(0.5).mul(u.ejectSpread.mul(speed));
      v.addAssign(boneV.mul(u.ejectGain).add(spread));
      ax.x.assign(u.ejectLife.mul(r0.add(0.5)));
    });

    const damp = select(ax.x.greaterThan(0), u.dampFree, u.dampHome);
    v.assign(clamp(v.mul(damp).add(acc.mul(u.dt)), vec2(-50, -50), vec2(50, 50)));
    p.assign(clamp(p.add(v.mul(u.dt)), vec2(-8, -8), vec2(8, 8)));
    ax.x.assign(max(ax.x.sub(u.dt), 0));
  })().compute(count);

  // Sprite material. Per-particle look is computed in the vertex stage.
  const material = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, depthTest: false, blending: THREE.AdditiveBlending });
  const rv = rand(keyStatic(13));
  const rh = rand(keyStatic(14));
  const sp: N = clamp(length(vel.element(idx)).div(2), 0, 1);
  const h: N = fract(u.hue.add(u.hueSpread.mul(rh.sub(0.5))).add(u.speedHue.mul(sp)).add(1));
  const rgbHue = clamp(abs(fract(vec3(h, h.add(2 / 3), h.add(1 / 3))).mul(6).sub(3)).sub(1), 0, 1);
  const rgb: N = mix(vec3(1, 1, 1), rgbHue, u.saturation).mul(u.brightness);
  const a = u.alpha.mul(u.presence).mul((aux.element(idx) as N).y);
  const vcol = vertexStage(vec4(rgb, a));
  const q = uv().sub(0.5).mul(2);
  const fall = clamp(float(1).sub(dot(q, q)), 0, 1);
  material.positionNode = vec3(pos.element(idx) as N, 0);
  // E[f^2] = 1 so variation does not change mean coverage.
  material.scaleNode = u.sizeWorld.mul(float(1).add(u.sizeVariation.mul(rv.mul(2).sub(1))).sqrt());
  material.colorNode = vec4(vcol.rgb, vcol.a.mul(fall.mul(fall)).mul(3));

  return { init, rebind, step, material, candidates: cand, maskNode, buffers: [pos, vel, bind, aux, cand] };
}
