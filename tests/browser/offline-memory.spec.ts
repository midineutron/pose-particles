import { expect, test } from '@playwright/test';
import { ensureLongVideo, openPage, render } from './offline-helpers';

/**
 * Criterion 4: long 1080p60 render streamed to disk (OPFS, same FileSystemWritableFileStream
 * path as the save picker) with flat memory: JS heap growth from minute 1 to the end < 200 MB.
 * Default 2 minutes; OFFLINE_MEMORY_MINUTES=6 for the full criterion.
 */
const MINUTES = Number(process.env.OFFLINE_MEMORY_MINUTES ?? 2);
const FPS = 60;

test.use({
  launchOptions: {
    args: ['--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
  },
});

async function heapGrowthMb(page: import('@playwright/test').Page, seconds: number, leakBytesPerFrame = 0) {
  const name = 'memory.mp4';
  const r = await render(page, {
    videoUrl: ensureLongVideo(seconds),
    synthSeconds: seconds,
    width: 1920,
    height: 1080,
    fps: FPS,
    target: 'opfs',
    name,
    memoryEvery: FPS * 10,
    leakBytesPerFrame,
  });
  await page.evaluate((n) => window.__offline!.remove(n), name);
  return r;
}

test(`criterion 4: ${MINUTES} min 1080p60 render keeps JS heap flat`, async ({ page }) => {
  test.setTimeout(MINUTES * 60_000 * 3 + 120_000);
  const seconds = MINUTES * 60;
  const logs: string[] = [];
  await openPage(page, logs);
  const r = await heapGrowthMb(page, seconds);
  expect(r.error).toBeUndefined();
  expect(r.frames).toBe(seconds * FPS);
  expect(r.framesOpen).toBe(0);
  expect(logs.filter((l) => /VideoFrame.*garbage collected/i.test(l))).toEqual([]);

  const mb = (b: number) => b / 2 ** 20;
  const atMinute1 = r.memory.find(([f]) => f >= 60 * FPS)!;
  const end = r.memory[r.memory.length - 1]!;
  const peak = Math.max(...r.memory.filter(([f]) => f >= 60 * FPS).map(([, b]) => b));
  console.log(
    `render ${r.frames} frames in ${r.elapsedSec.toFixed(1)} s = ${r.renderFps.toFixed(1)} fps; ` +
      `${(r.bytes / 1e6).toFixed(0)} MB written; heap min1 ${mb(atMinute1[1]).toFixed(1)} MB, ` +
      `end ${mb(end[1]).toFixed(1)} MB, peak ${mb(peak).toFixed(1)} MB, growth ${mb(end[1] - atMinute1[1]).toFixed(1)} MB`,
  );
  expect(r.memory.length).toBeGreaterThan(6);
  expect(mb(end[1] - atMinute1[1])).toBeLessThan(200);
  expect(mb(peak - atMinute1[1])).toBeLessThan(200);
});

test('teeth: a per-frame leak (96 KB/frame) fails the heap budget', async ({ page }) => {
  test.setTimeout(300_000);
  await openPage(page);
  const r = await heapGrowthMb(page, 120, 96 * 1024);
  const min1 = r.memory.find(([f]) => f >= 60 * FPS)!;
  const end = r.memory[r.memory.length - 1]!;
  const growth = (end[1] - min1[1]) / 2 ** 20;
  console.log(`leak teeth: growth ${growth.toFixed(1)} MB`);
  expect(growth).toBeGreaterThanOrEqual(200);
});
