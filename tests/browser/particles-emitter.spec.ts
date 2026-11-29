import { expect, test, type Browser } from '@playwright/test';
import type { BoneProfile, ParticlesHarnessResult } from '../../dev/particles.harness';

/**
 * Body structure around the bones on the static synthetic pose (motion=0),
 * 640x360, no trails or bloom so the frame is the particle deposit itself.
 * Profiles are mean luma binned by distance from the limb bone axes in units
 * of the capsule radius r (bin width 0.2 r), see dev/particles.harness.ts.
 */
const BASE = 'count=200000&width=640&height=360&seed=7&motion=0&profile=1&p.post.bloomStrength=0&p.post.trailHalfLife=0';

async function profileOf(browser: Browser, query: string): Promise<ParticlesHarnessResult & { profile: BoneProfile }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const logs: string[] = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  await page.goto(`/dev/particles.harness.html?${BASE}&${query}`);
  await page.waitForFunction(() => window.__particles !== undefined, null, { timeout: 120_000 });
  const result = (await page.evaluate(() => window.__particles)) as ParticlesHarnessResult;
  await context.close();
  if (!result.ok || !result.profile) throw new Error(`harness failed: ${result.error}\n${logs.join('\n')}`);
  return result as ParticlesHarnessResult & { profile: BoneProfile };
}

const fmt = (p: BoneProfile) => p.bins.slice(0, 10).map((v) => v.toFixed(1)).join(' ');

/**
 * Regression: low-band push and onset kick used to displace every particle a
 * fixed distance along its bone normal, opening a particle-free band along
 * every bone axis (a black skeleton inside the body). Pulse preset, fake
 * 120 BPM audio, last frame 10 frames after a beat (onset kick + low push at
 * their widest). Axis luma (|d| < 0.2 r) must be at least 75% of the
 * brightest band within 1.6 r. Before the fix: axis 51, peak 99 (0.52).
 */
test('fill mode: low push + onset kick keep the bone axis lit (no hollow skeleton)', async ({ browser }) => {
  const r = await profileOf(browser, `frames=100&preset=${encodeURIComponent('Pulse (builtin)')}&p.particles.emission=0`);
  const p = r.profile;
  const axis = p.bins[0]!;
  const peak = Math.max(...p.bins.slice(0, 8));
  console.log(`[hollow] bins(0.2r): ${fmt(p)} | axis ${axis.toFixed(1)} peak ${peak.toFixed(1)} ratio ${(axis / peak).toFixed(2)}`);
  expect(peak).toBeGreaterThan(10);
  expect(axis / peak).toBeGreaterThan(0.75);
});

const meanOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Emitter mode (emission 1), static pose, default fake audio. Near the bone
 * (0..0.4 r) must be the brightest band and the body must fall off toward
 * the silhouette edge (0.8..1 r at most half as bright). Beyond the edge
 * (1.2..3 r): with emitReach 1 under 5% of the near-bone luma; with
 * emitReach 2 an aura at least 4x brighter than that. Measured on M1 Max:
 * reach 1 near 69, edge 27, beyond 1.1; reach 2 beyond 10.3.
 */
test('emitter: brightest on the bones, falls off to the silhouette edge, aura only with reach > 1', async ({ browser }) => {
  const q = 'frames=100&p.particles.emission=1';
  const r1 = (await profileOf(browser, `${q}&p.particles.emitReach=1`)).profile;
  const r2 = (await profileOf(browser, `${q}&p.particles.emitReach=2`)).profile;
  const near = meanOf(r1.bins.slice(0, 2));
  const mid = meanOf(r1.bins.slice(2, 4));
  const edge = r1.bins[4]!;
  const beyond1 = meanOf(r1.bins.slice(6, 15));
  const beyond2 = meanOf(r2.bins.slice(6, 15));
  console.log(`[emitter] reach 1 bins(0.2r): ${fmt(r1)} | reach 2: ${fmt(r2)}`);
  console.log(`[emitter] near ${near.toFixed(1)} mid ${mid.toFixed(1)} edge ${edge.toFixed(1)} beyond: reach1 ${beyond1.toFixed(2)} reach2 ${beyond2.toFixed(2)}`);
  expect(near).toBeGreaterThan(10);
  expect(near).toBeGreaterThan(mid);
  expect(mid).toBeGreaterThan(edge);
  expect(edge / near).toBeLessThan(0.5);
  expect(beyond1 / near).toBeLessThan(0.05);
  expect(beyond2).toBeGreaterThan(beyond1 * 4);
});

async function run(browser: Browser, query: string, timeout = 240_000): Promise<ParticlesHarnessResult> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/dev/particles.harness.html?${query}`);
  await page.waitForFunction(() => window.__particles !== undefined, null, { timeout });
  const result = (await page.evaluate(() => window.__particles)) as ParticlesHarnessResult;
  await context.close();
  if (!result.ok) throw new Error(`harness failed: ${result.error}`);
  return result;
}

test('emitter: identical frame hashes across runs (emission 1, dancing pose, fake audio)', async ({ browser }) => {
  const q = 'frames=60&count=20000&width=320&height=180&seed=7&p.particles.emission=1';
  const a = await run(browser, q);
  const b = await run(browser, q);
  expect(a.nonBlankFrames).toBe(60);
  expect(new Set(a.hashes).size).toBeGreaterThan(60 * 0.8);
  expect(b.hashes).toEqual(a.hashes);
});

test('emitter: no body before video start keeps frames exactly black', async ({ browser }) => {
  const r = await run(browser, 'frames=20&count=20000&width=320&height=180&seed=7&start=10&p.particles.emission=1');
  expect(r.luma.slice(0, 10)).toEqual(new Array(10).fill(0));
  expect(Math.min(...r.luma.slice(10))).toBeGreaterThan(0);
});

/** Same tolerance and reasoning as the fill-mode test in particles-sim.spec.ts. */
test('emitter: count independence, mean luminance at 100k vs 1M (1080p) within 10%', async ({ browser }) => {
  test.setTimeout(300_000);
  const q = (n: number) => `mode=lum&frames=60&count=${n}&width=1920&height=1080&seed=7&p.particles.emission=1`;
  const a = meanOf((await run(browser, q(100_000))).luma.slice(-20));
  const b = meanOf((await run(browser, q(1_000_000))).luma.slice(-20));
  console.log(`[emitter] mean luma: 100k ${a.toFixed(2)}, 1M ${b.toFixed(2)}, ratio ${(b / a).toFixed(3)}`);
  expect(a).toBeGreaterThan(2);
  expect(Math.abs(b / a - 1)).toBeLessThan(0.1);
});
