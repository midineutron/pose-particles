/**
 * Determinism harness page (harness.html). Steps N frames by frameIndex,
 * reads back each frame and SHA-256 hashes it. Results are published on
 * window.__harness for Playwright (tests/browser/determinism.spec.ts).
 *
 * Query params: frames, count, width, height, seed, fps, probe=random (teeth check).
 */
import { NO_MUSICAL_TIME, ZERO_FEATURES, emptyPose, makeFrameClock, sha256Hex } from '../core';
import { createRenderer } from '../particles/createRenderer';
import { TestScene } from './testScene';

export interface HarnessResult {
  ok: boolean;
  error?: string;
  adapter?: string;
  hashes: string[];
  nonBlankFrames: number;
}

declare global {
  interface Window {
    __harness?: HarnessResult;
  }
}

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => Number(q.get(k) ?? d);

async function run(): Promise<HarnessResult> {
  const frames = num('frames', 30);
  const width = num('width', 320);
  const height = num('height', 180);
  const fps = num('fps', 60);
  const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
  canvas.width = width;
  canvas.height = height;
  const renderer = await createRenderer(canvas, width, height);
  const adapterInfo = (renderer.backend as { device?: GPUDevice }).device?.adapterInfo;
  const sim = new TestScene(q.get('probe') === 'random');
  await sim.init({ renderer }, { count: num('count', 20_000), width, height, seed: num('seed', 1) });

  const hashes: string[] = [];
  let nonBlankFrames = 0;
  for (let f = 0; f < frames; f++) {
    const clock = makeFrameClock(f, fps);
    // Synthetic deterministic feature so params vary per frame.
    const features = { ...ZERO_FEATURES, low: (f % 20) / 20 };
    sim.step({ clock, features, pose: emptyPose(), musical: NO_MUSICAL_TIME, params: {} });
    sim.render();
    const px = await sim.readPixels();
    if (px.data.some((b, i) => i % 4 !== 3 && b !== 0)) nonBlankFrames++;
    hashes.push(await sha256Hex(px.data));
  }
  sim.dispose();
  renderer.dispose();
  return { ok: true, adapter: adapterInfo ? `${adapterInfo.vendor} ${adapterInfo.architecture}` : 'unknown', hashes, nonBlankFrames };
}

run().then(
  (r) => (window.__harness = r),
  (e: unknown) => (window.__harness = { ok: false, error: String(e), hashes: [], nonBlankFrames: 0 }),
);
