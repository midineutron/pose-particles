/**
 * Real-sim harness (PoseParticleSim + post) driven by SyntheticPose and fake
 * audio. Results on window.__particles for tests/browser/particles-*.spec.ts.
 *
 * Query: mode=hash|lum|perf, frames, count, width, height, seed, fps,
 * start (first body frame), warmup (perf), probe=random (teeth check: jitters
 * the inputs with Math.random, which must break hash equality), preset=<builtin
 * name> (params resolved per frame through the real mapping engine at 120 BPM),
 * motion (synthetic pose motion, default 1), f.<feature>=value (hold a
 * FeatureFrame field constant), profile=1 (bone profile of the last frame,
 * 16:9 output only).
 */
import { LANDMARK_STRIDE, POSE_BONES, ZERO_FEATURES, NO_MUSICAL_TIME, makeFrameClock, sha256Hex, type FeatureFrame, type PoseFrame } from '../src/core';
import { createAppRegistry } from '../src/app/registry';
import { createRenderer } from '../src/particles/createRenderer';
import { BUILTIN_PRESETS, resolveParams } from '../src/mapping';
import { PoseParticleSim, SyntheticPose, syntheticBoneRadius } from '../src/particles';
import { OfflineMusicalTimeSource } from '../src/time';
import { fakeFeatures } from './particles.shared';

export interface ParticlesHarnessResult {
  ok: boolean;
  error?: string;
  adapter?: string;
  hashes: string[];
  /** Mean Rec.709 luma (0..255) per frame, sRGB-encoded bytes. */
  luma: number[];
  /** Fraction of pixels per frame with luma >= 250 (clipped highlights). */
  clipped: number[];
  /** 99th percentile luma of the lit (luma >= 1) pixels per frame: how bright the body itself is. */
  litP99: number[];
  nonBlankFrames: number;
  /** perf mode: per-frame ms (step + render + GPU completion). */
  frameMs?: number[];
  /** perf mode: pipelined throughput, total ms / frames without per-frame sync. */
  pipelinedMs?: number;
  /** profile=1: luma of the last frame around the limb bones, see boneProfile(). */
  profile?: BoneProfile;
}

/**
 * Mean luma (0..255) of the last frame around the limb bones (upper arms,
 * forearms, thighs, shins; middle 60% of each bone), binned by the pixel's
 * distance from the bone axis over the bone's capsule radius r. `bins[i]`
 * covers [i, i + 1) * PROFILE_BIN of r; bins past 1 are outside the
 * silhouette. Only pixels whose nearest bone is that limb bone count, and
 * the outside bins exclude pixels inside the mask (other body parts).
 */
export interface BoneProfile {
  readonly binWidth: number;
  readonly bins: number[];
  readonly counts: number[];
  /** Mean luma of every pixel outside the mask (dilated by 2 px). */
  readonly outsideMask: number;
  /** Pixel rows run bottom-up (detected: the orientation with more light inside the mask). */
  readonly bottomUp: boolean;
}
const PROFILE_BIN = 0.2;
const PROFILE_BINS = 15;
const PROFILE_BONES = [4, 5, 10, 11, 16, 17, 21, 22];

declare global {
  interface Window {
    __particles?: ParticlesHarnessResult;
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => Number(q.get(k) ?? d);

function lumaStats(px: Uint8Array): { mean: number; clipped: number; litP99: number } {
  let s = 0;
  let c = 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < px.length; i += 4) {
    const y = 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
    s += y;
    if (y >= 250) c++;
    hist[Math.min(255, Math.round(y))]!++;
  }
  let lit = 0;
  for (let v = 1; v < 256; v++) lit += hist[v]!;
  let acc = 0;
  let litP99 = 0;
  for (let v = 255; v >= 1; v--) {
    acc += hist[v]!;
    if (acc >= lit * 0.01) {
      litP99 = v;
      break;
    }
  }
  return { mean: s / (px.length / 4), clipped: c / (px.length / 4), litP99 };
}

function boneProfile(px: Uint8Array, width: number, height: number, pose: PoseFrame): BoneProfile {
  const aspect = pose.sourceWidth / pose.sourceHeight;
  if (Math.abs(width / height - aspect) > 1e-3) throw new Error('profile needs output aspect = source aspect');
  const lm = pose.landmarks;
  const mask = pose.mask!;
  // Body units: x = (u - 0.5) * aspect, y = v (image-height units, as SyntheticPose.joints).
  const jx = (j: number) => (lm[j * LANDMARK_STRIDE]! - 0.5) * aspect;
  const jy = (j: number) => lm[j * LANDMARK_STRIDE + 1]!;
  const inMask = (u: number, v: number) => {
    const mx = Math.min(mask.width - 1, Math.max(0, Math.floor(u * mask.width)));
    const my = Math.min(mask.height - 1, Math.max(0, Math.floor(v * mask.height)));
    return mask.data[my * mask.width + mx]! >= 128;
  };
  // FramePixels row order is implementation-defined: pick the one that puts the light on the body.
  const lumaAt = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
  };
  let topDown = 0, bottomUp = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!inMask((x + 0.5) / width, (y + 0.5) / height)) continue;
      topDown += lumaAt(x, y);
      bottomUp += lumaAt(x, height - 1 - y);
    }
  }
  const flip = bottomUp > topDown;
  const sum = new Array<number>(PROFILE_BINS).fill(0);
  const cnt = new Array<number>(PROFILE_BINS).fill(0);
  let outSum = 0;
  let outCnt = 0;
  const dil = 2 / height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const luma = lumaAt(x, flip ? height - 1 - y : y);
      const u = (x + 0.5) / width, v = (y + 0.5) / height;
      const inside = inMask(u, v);
      if (!inside && !inMask(u + dil, v) && !inMask(u - dil, v) && !inMask(u, v + dil) && !inMask(u, v - dil)) {
        outSum += luma;
        outCnt++;
      }
      const bx = (u - 0.5) * aspect, by = v;
      let best = Infinity, bestBone = -1, bestT = 0;
      POSE_BONES.forEach(([a, b], k) => {
        const ax = jx(a), ay = jy(a), dx = jx(b) - ax, dy = jy(b) - ay;
        const t = Math.min(1, Math.max(0, ((bx - ax) * dx + (by - ay) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot(bx - ax - dx * t, by - ay - dy * t) / syntheticBoneRadius(k);
        if (d < best) [best, bestBone, bestT] = [d, k, t];
      });
      if (!PROFILE_BONES.includes(bestBone) || bestT < 0.2 || bestT > 0.8) continue;
      const bin = Math.floor(best / PROFILE_BIN);
      if (bin >= PROFILE_BINS || (best > 1 && inside)) continue;
      sum[bin]! += luma;
      cnt[bin]!++;
    }
  }
  return { binWidth: PROFILE_BIN, bins: sum.map((s, i) => (cnt[i] ? s / cnt[i]! : 0)), counts: cnt, outsideMask: outCnt ? outSum / outCnt : 0, bottomUp: flip };
}

async function run(): Promise<ParticlesHarnessResult> {
  const mode = q.get('mode') ?? 'hash';
  const frames = num('frames', 30);
  const width = num('width', 320);
  const height = num('height', 180);
  const fps = num('fps', 60);
  const probe = q.get('probe') === 'random';
  const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
  canvas.width = width;
  canvas.height = height;
  const renderer = await createRenderer(canvas, width, height);
  const device = (renderer.backend as { device?: GPUDevice }).device!;
  const adapterInfo = device.adapterInfo;
  const sim = new PoseParticleSim();
  const preset = q.has('preset') ? BUILTIN_PRESETS.find((p) => p.name === q.get('preset')) : undefined;
  if (q.has('preset') && !preset) throw new Error(`unknown preset ${q.get('preset')}`);
  await sim.init({ renderer }, { count: num('count', 20_000), width, height, seed: preset?.seed ?? num('seed', 1) });
  const gen = new SyntheticPose({ fps, startFrame: num('start', 0), motion: num('motion', 1) });
  // f.<feature>=value holds a FeatureFrame field constant, e.g. f.low=1&f.onset=1
  const featureOverrides: Partial<Record<keyof FeatureFrame, number>> = {};
  for (const [k, v] of q) if (k.startsWith('f.')) featureOverrides[k.slice(2) as keyof FeatureFrame] = Number(v);
  // p.<param id>=value overrides, e.g. p.post.bloomStrength=0
  const params: Record<string, number> = {};
  for (const [k, v] of q) if (k.startsWith('p.')) params[k.slice(2)] = Number(v);
  const registry = preset ? createAppRegistry() : null;
  const musicalSource = new OfflineMusicalTimeSource(120, 0);

  const input = (f: number) => {
    const clock = makeFrameClock(f, fps);
    let features = mode === 'lum' && !preset ? { ...ZERO_FEATURES, mid: 0.5 } : fakeFeatures(f, fps);
    features = { ...features, ...featureOverrides };
    if (probe) features = { ...features, low: features.low + Math.random() * 1e-3 };
    if (preset && registry) {
      const musical = musicalSource.at(clock);
      const resolved = resolveParams(registry, { params: { ...preset.params, ...params }, mappings: preset.mappings, features, musical });
      return { clock, features, pose: gen.at(f), musical, params: resolved };
    }
    return { clock, features, pose: gen.at(f), musical: NO_MUSICAL_TIME, params };
  };

  const result: ParticlesHarnessResult = {
    ok: true,
    adapter: adapterInfo ? `${adapterInfo.vendor} ${adapterInfo.architecture}` : 'unknown',
    hashes: [],
    luma: [],
    clipped: [],
    litP99: [],
    nonBlankFrames: 0,
  };

  if (mode === 'perf') {
    const warmup = num('warmup', 30);
    const frameMs: number[] = [];
    let f = 0;
    for (; f < warmup; f++) {
      sim.step(input(f));
      sim.render();
    }
    await device.queue.onSubmittedWorkDone();
    // Pose generation is CPU work the live app does elsewhere (worker); prebuild inputs so timing is sim + post only.
    const inputs = Array.from({ length: frames * 2 }, (_, i) => input(f + i));
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now();
      sim.step(inputs[i]!);
      sim.render();
      await device.queue.onSubmittedWorkDone();
      frameMs.push(performance.now() - t0);
    }
    const t0 = performance.now();
    for (let i = frames; i < frames * 2; i++) {
      sim.step(inputs[i]!);
      sim.render();
    }
    await device.queue.onSubmittedWorkDone();
    result.pipelinedMs = (performance.now() - t0) / frames;
    result.frameMs = frameMs;
  } else {
    for (let f = 0; f < frames; f++) {
      sim.step(input(f));
      sim.render();
      const px = await sim.readPixels();
      let nonBlank = false;
      for (let i = 0; i < px.data.length; i += 4) if (px.data[i]! | px.data[i + 1]! | px.data[i + 2]!) { nonBlank = true; break; }
      if (nonBlank) result.nonBlankFrames++;
      result.hashes.push(await sha256Hex(px.data));
      const st = lumaStats(px.data);
      result.luma.push(st.mean);
      result.clipped.push(st.clipped);
      result.litP99.push(st.litP99);
      if (f === frames - 1 && q.get('profile') === '1') result.profile = boneProfile(px.data, width, height, gen.at(f));
    }
  }
  if (q.get('keep') !== '1') {
    sim.dispose();
    renderer.dispose();
  }
  return result;
}

run().then(
  (r) => (window.__particles = r),
  (e: unknown) => {
    console.error(e);
    window.__particles = { ok: false, error: String((e as Error)?.stack ?? e), hashes: [], luma: [], clipped: [], litP99: [], nonBlankFrames: 0 };
  },
);
