import { expect, test, type Page } from '@playwright/test';
import type { ParticlesHarnessResult } from '../../dev/particles.harness';

/**
 * Performance of step + render (sim compute, particle raster, trails, bloom,
 * composite, canvas blit), excluding readback and pose generation.
 * frameMs syncs on GPU completion every frame (pessimistic: no CPU/GPU
 * overlap); pipelinedMs is throughput without per-frame sync.
 *
 * Budgets: 100k @ 1080p p99 < 16.7 ms (criterion 9 budget, live), and
 * 1M @ 1080p < 20 ms (offline budget toward criterion 5). Other GPU load on
 * the machine inflates these; PERF_LOG_ONLY=1 logs without asserting.
 */
async function perf(page: Page, q: string): Promise<{ p50: number; p99: number; max: number; pipelined: number }> {
  await page.goto(`/dev/particles.harness.html?mode=perf&${q}`);
  await page.waitForFunction(() => window.__particles !== undefined, null, { timeout: 240_000 });
  const r = (await page.evaluate(() => window.__particles)) as ParticlesHarnessResult;
  if (!r.ok) throw new Error(r.error);
  const s = [...r.frameMs!].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return { p50: pct(0.5), p99: pct(0.99), max: s[s.length - 1]!, pipelined: r.pipelinedMs! };
}

const fmt = (x: { p50: number; p99: number; max: number; pipelined: number }) =>
  `p50 ${x.p50.toFixed(2)} ms, p99 ${x.p99.toFixed(2)} ms, max ${x.max.toFixed(2)} ms, pipelined ${x.pipelined.toFixed(2)} ms/frame`;
const strict = process.env.PERF_LOG_ONLY !== '1';

test('perf: 100k particles at 1920x1080 (live budget)', async ({ page }) => {
  test.setTimeout(300_000);
  const r = await perf(page, 'frames=600&count=100000&width=1920&height=1080&warmup=60');
  console.log(`100k 1080p: ${fmt(r)}`);
  if (strict) expect(r.p99).toBeLessThan(16.7);
});

test('perf: 1M particles at 1920x1080 (offline budget)', async ({ page }) => {
  test.setTimeout(300_000);
  const r = await perf(page, 'frames=300&count=1000000&width=1920&height=1080&warmup=30');
  console.log(`1M 1080p: ${fmt(r)}`);
  if (strict) expect(r.p50).toBeLessThan(20);
});
