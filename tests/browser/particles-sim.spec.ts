import { expect, test, type Browser } from '@playwright/test';
import type { ParticlesHarnessResult } from '../../dev/particles.harness';

/**
 * Real PoseParticleSim + post (trails, bloom) on dev/particles.harness.html,
 * driven by SyntheticPose and deterministic fake audio.
 */
const BASE = 'frames=60&count=20000&width=320&height=180&seed=7';

async function runHarness(browser: Browser, query: string, timeout = 120_000): Promise<ParticlesHarnessResult> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const logs: string[] = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  await page.goto(`/dev/particles.harness.html?${query}`);
  await page.waitForFunction(() => window.__particles !== undefined, null, { timeout });
  const result = (await page.evaluate(() => window.__particles)) as ParticlesHarnessResult;
  await context.close();
  if (!result.ok) throw new Error(`harness failed: ${result.error}\n${logs.join('\n')}`);
  return result;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

test('criterion 1: real sim + post produce identical frame hashes across runs', async ({ browser }) => {
  const a = await runHarness(browser, BASE);
  const b = await runHarness(browser, BASE);
  console.log(`adapter: ${a.adapter}; frames: ${a.hashes.length}; non-blank: ${a.nonBlankFrames}`);
  expect(a.hashes).toHaveLength(60);
  expect(a.nonBlankFrames).toBe(60);
  expect(new Set(a.hashes).size).toBeGreaterThan(60 * 0.8);
  expect(b.hashes).toEqual(a.hashes);
});

test('criterion 1 at 1M particles, 1920x1080', async ({ browser }) => {
  test.setTimeout(300_000);
  const q = 'frames=30&count=1000000&width=1920&height=1080&seed=7';
  const a = await runHarness(browser, q, 240_000);
  const b = await runHarness(browser, q, 240_000);
  expect(a.nonBlankFrames).toBe(30);
  expect(new Set(a.hashes).size).toBeGreaterThan(30 * 0.8);
  expect(b.hashes).toEqual(a.hashes);
});

test('a different seed produces different frames', async ({ browser }) => {
  const a = await runHarness(browser, BASE.replace('frames=60', 'frames=5'));
  const b = await runHarness(browser, BASE.replace('frames=60', 'frames=5').replace('seed=7', 'seed=8'));
  expect(b.hashes[4]).not.toBe(a.hashes[4]);
});

test('negative control: Math.random in the inputs is caught', async ({ browser }) => {
  const q = `${BASE.replace('frames=60', 'frames=20')}&probe=random`;
  const a = await runHarness(browser, q);
  const b = await runHarness(browser, q);
  expect(b.hashes).not.toEqual(a.hashes);
});

test('no body before video start: frames are exactly black until the person appears', async ({ browser }) => {
  const r = await runHarness(browser, `${BASE.replace('frames=60', 'frames=20')}&start=10`);
  expect(r.luma.slice(0, 10)).toEqual(new Array(10).fill(0));
  expect(Math.min(...r.luma.slice(10))).toBeGreaterThan(0);
});

/**
 * Count independence. densityScales keeps expected deposited energy per frame
 * area constant (unit-tested exactly), so the remaining difference comes from
 * the nonlinear stages (soft clip, bloom threshold, 8-bit sRGB quantization)
 * and from 10x more independent samples. Measured ~3% on M1 Max; a 10%
 * relative band is below an obvious brightness change while still failing
 * hard without the scaling (1M particles at reference alpha/size is ~10x
 * brighter before clipping).
 */
test('count independence: mean luminance at 100k vs 1M (1080p) within 10%', async ({ browser }) => {
  test.setTimeout(300_000);
  const q = (n: number) => `mode=lum&frames=60&count=${n}&width=1920&height=1080&seed=7`;
  const a = mean((await runHarness(browser, q(100_000))).luma.slice(-20));
  const b = mean((await runHarness(browser, q(1_000_000), 240_000)).luma.slice(-20));
  console.log(`mean luma: 100k ${a.toFixed(2)}, 1M ${b.toFixed(2)}, ratio ${(b / a).toFixed(3)}`);
  expect(a).toBeGreaterThan(5);
  expect(Math.abs(b / a - 1)).toBeLessThan(0.1);
});

test('resolution independence: mean luminance at 960x540 vs 1920x1080 within 10%', async ({ browser }) => {
  const q = (w: number, h: number) => `mode=lum&frames=60&count=100000&width=${w}&height=${h}&seed=7`;
  const a = mean((await runHarness(browser, q(1920, 1080))).luma.slice(-20));
  const b = mean((await runHarness(browser, q(960, 540))).luma.slice(-20));
  console.log(`mean luma: 1080p ${a.toFixed(2)}, 540p ${b.toFixed(2)}`);
  expect(Math.abs(b / a - 1)).toBeLessThan(0.1);
});
