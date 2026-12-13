import { expect, test, type Browser } from '@playwright/test';
import type { ParticlesHarnessResult } from '../../dev/particles.harness';

/**
 * Bone-capsule sampling blend (particles.capsuleBlend).
 *
 * The blend mixes the two home-sampling sources per particle: the mask
 * silhouette (0) and bone capsules (1). Decided on each rebind from the seeded
 * stream, so it must stay deterministic and count-independent, and at the
 * default 0 it must be bit-identical to the pre-blend behavior.
 *
 * These run on dev/particles.harness.html (real PoseParticleSim + SyntheticPose),
 * which supplies a mask, so the blend is exercised on its masked path.
 */
const BASE = 'frames=40&count=20000&width=320&height=180&seed=7&motion=1';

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

test('capsuleBlend default (0) is deterministic across runs', async ({ browser }) => {
  const a = await runHarness(browser, BASE);
  const b = await runHarness(browser, BASE);
  expect(a.hashes).toHaveLength(40);
  expect(a.nonBlankFrames).toBe(40);
  expect(new Set(a.hashes).size).toBeGreaterThan(40 * 0.8);
  expect(b.hashes).toEqual(a.hashes);
});

test('capsuleBlend at a mid value stays deterministic and differs from the mask-only default', async ({ browser }) => {
  const base = await runHarness(browser, BASE);
  const a = await runHarness(browser, `${BASE}&p.particles.capsuleBlend=0.5`);
  const b = await runHarness(browser, `${BASE}&p.particles.capsuleBlend=0.5`);
  // Deterministic: same inputs, same frames.
  expect(a.hashes).toHaveLength(40);
  expect(b.hashes).toEqual(a.hashes);
  // The scene still renders (blend did not blank the body).
  expect(a.nonBlankFrames).toBe(40);
  // It actually changes placement versus the default mask-only path.
  expect(a.hashes).not.toEqual(base.hashes);
});

test('capsuleBlend at 1 (pure capsules) is deterministic', async ({ browser }) => {
  const a = await runHarness(browser, `${BASE}&p.particles.capsuleBlend=1`);
  const b = await runHarness(browser, `${BASE}&p.particles.capsuleBlend=1`);
  expect(a.hashes).toHaveLength(40);
  expect(a.nonBlankFrames).toBe(40);
  expect(b.hashes).toEqual(a.hashes);
});

test('capsuleBlend is count-independent: mean luminance 100k vs 1M within 10% at blend 0.5', async ({ browser }) => {
  test.setTimeout(300_000);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const q = (n: number) => `mode=lum&frames=40&count=${n}&width=1920&height=1080&seed=7&p.particles.capsuleBlend=0.5`;
  const a = mean((await runHarness(browser, q(100_000), 240_000)).luma.slice(-15));
  const b = mean((await runHarness(browser, q(1_000_000), 240_000)).luma.slice(-15));
  console.log(`[capsuleBlend] mean luma 100k ${a.toFixed(2)}, 1M ${b.toFixed(2)}, ratio ${(b / a).toFixed(3)}`);
  expect(a).toBeGreaterThan(2);
  expect(Math.abs(b / a - 1)).toBeLessThan(0.1);
});