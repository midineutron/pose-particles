import { expect, test } from '@playwright/test';
import { appRender, ensurePersonVideo, openApp } from './app-helpers';

/**
 * Criterion 5 measurement (opt-in: PERF=1, PERF_SECONDS default 30): render a
 * PERF_SECONDS clip through the real pipeline at 1080p60 with 1M particles,
 * once with a cold pose cache and once warm, and extrapolate to a 4-minute
 * song. Streams to OPFS (same code path as a picked file). Prints the cost of
 * each stage; the profile adds one GPU sync per frame, so it is slightly
 * pessimistic.
 */
const SECONDS = Number(process.env.PERF_SECONDS ?? 30);
const SONG = 240;
const BUDGET_SEC = 12 * 60;

test('criterion 5: 1080p60, 1M particles, extrapolated to a 4-minute song', async ({ page }) => {
  test.skip(process.env.PERF !== '1', 'set PERF=1 to run the criterion 5 measurement');
  test.setTimeout(30 * 60_000);
  const video = await ensurePersonVideo(SECONDS, 30, 1080);
  test.skip(!video, 'person fixture unavailable (offline?)');
  await openApp(page);
  const base = {
    synthSeconds: SECONDS,
    videoUrl: video,
    output: '1080p60',
    count: 1_000_000,
    target: 'opfs' as const,
    name: 'perf.mp4',
    profile: true,
  };
  const report = (label: string, r: Awaited<ReturnType<typeof appRender>>) => {
    const p = r.profile!;
    const s = (ms: number) => `${(ms / 1000).toFixed(1)} s (${((ms / p.totalMs) * 100).toFixed(0)}%, ${(ms / p.frames).toFixed(2)} ms/frame)`;
    const projected = (p.totalMs / 1000) * (SONG / SECONDS);
    console.log(
      `[crit5 ${label}] ${SECONDS} s clip, ${p.frames} frames, ${p.poseFrames} source frames, ${r.inferenceCalls} inferences\n` +
        `  total   ${(p.totalMs / 1000).toFixed(1)} s = ${(p.frames / (p.totalMs / 1000)).toFixed(1)} fps -> 4-min song ${(projected / 60).toFixed(2)} min ` +
        `(${(projected / SONG).toFixed(2)}x real time, budget 12 min = 3x)\n` +
        `  pose    ${s(p.poseMs)}\n  decode  ${s(p.decodeMs)}\n  simCPU  ${s(p.simCpuMs)}\n  simGPU  ${s(p.simGpuMs)}\n` +
        `  capture ${s(p.captureMs)} (VideoFrame readback + encode submit)\n  encode  ${s(p.encodeWaitMs)} (encoder backpressure)\n` +
        `  other   ${s(p.totalMs - p.poseMs - p.decodeMs - p.simCpuMs - p.simGpuMs - p.captureMs - p.encodeWaitMs)}`,
    );
    return projected;
  };
  const cold = await appRender(page, { ...base, clearCache: true });
  expect(cold.frames).toBe(SECONDS * 60);
  const coldProjected = report('cold pose cache', cold);
  const warm = await appRender(page, base);
  expect(warm.inferenceCalls).toBe(0);
  report('warm pose cache', warm);
  expect(coldProjected).toBeLessThan(BUDGET_SEC);
});
