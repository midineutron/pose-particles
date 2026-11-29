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
