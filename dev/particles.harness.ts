/**
 * Real-sim harness (PoseParticleSim + post) driven by SyntheticPose and fake
 * audio. Results on window.__particles for tests/browser/particles-*.spec.ts.
 *
 * Query: mode=hash|lum|perf, frames, count, width, height, seed, fps,
 * start (first body frame), warmup (perf), probe=random (teeth check: jitters
 * the inputs with Math.random, which must break hash equality).
 */
import { ZERO_FEATURES, NO_MUSICAL_TIME, makeFrameClock, sha256Hex } from '../src/core';
import { createRenderer } from '../src/dev/createRenderer';
import { PoseParticleSim, SyntheticPose } from '../src/particles';
import { fakeFeatures } from './particles.shared';

export interface ParticlesHarnessResult {
  ok: boolean;
  error?: string;
  adapter?: string;
  hashes: string[];
  /** Mean Rec.709 luma (0..255) per frame, sRGB-encoded bytes. */
  luma: number[];
  nonBlankFrames: number;
  /** perf mode: per-frame ms (step + render + GPU completion). */
  frameMs?: number[];
  /** perf mode: pipelined throughput, total ms / frames without per-frame sync. */
  pipelinedMs?: number;
}

declare global {
  interface Window {
    __particles?: ParticlesHarnessResult;
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => Number(q.get(k) ?? d);

function meanLuma(px: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < px.length; i += 4) s += 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
  return s / (px.length / 4);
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
  await sim.init({ renderer }, { count: num('count', 20_000), width, height, seed: num('seed', 1) });
  const gen = new SyntheticPose({ fps, startFrame: num('start', 0) });
  // p.<param id>=value overrides, e.g. p.post.bloomStrength=0
  const params: Record<string, number> = {};
  for (const [k, v] of q) if (k.startsWith('p.')) params[k.slice(2)] = Number(v);

  const input = (f: number) => {
    const clock = makeFrameClock(f, fps);
    let features = mode === 'lum' ? { ...ZERO_FEATURES, mid: 0.5 } : fakeFeatures(f, fps);
    if (probe) features = { ...features, low: features.low + Math.random() * 1e-3 };
    return { clock, features, pose: gen.at(f), musical: NO_MUSICAL_TIME, params };
  };

  const result: ParticlesHarnessResult = {
    ok: true,
    adapter: adapterInfo ? `${adapterInfo.vendor} ${adapterInfo.architecture}` : 'unknown',
    hashes: [],
    luma: [],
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
      result.luma.push(meanLuma(px.data));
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
    window.__particles = { ok: false, error: String((e as Error)?.stack ?? e), hashes: [], luma: [], nonBlankFrames: 0 };
  },
);
