import { expect, test, type Browser } from '@playwright/test';
import type { ParticlesHarnessResult } from '../../dev/particles.harness';

/**
 * Orientation independence: each builtin preset (params resolved per frame by
 * the real mapping engine) on the same synthetic 16:9 pose and fake audio,
 * rendered at 1920x1080 and 1080x1920 with the default fit (contain). The
 * portrait frame shows the same body smaller, so it must not look brighter
 * or clip more. Tolerances: 99th percentile luma of the lit pixels (how bright
 * the body is) within 20%, clipped (luma >= 250) fraction no more than 0.1
 * percentage points above landscape, and frame luma per unit of placed-image
 * area within 25%. Measured on M1 Max: 1.03-1.10 and lit p99 within 3%; before
 * scaling sprites and spatial params by the placed image (k = sy / 2) it was
 * 6-10x, with 1-3% of the portrait frame clipped.
 */
const COUNT = 100_000;
const presets = ['Pulse (builtin)', 'Drift (builtin)', 'Shatter (builtin)'];

async function runHarness(browser: Browser, query: string): Promise<ParticlesHarnessResult> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/dev/particles.harness.html?${query}`);
  await page.waitForFunction(() => window.__particles !== undefined, null, { timeout: 120_000 });
  const result = (await page.evaluate(() => window.__particles)) as ParticlesHarnessResult;
  await context.close();
  if (!result.ok) throw new Error(`harness failed: ${result.error}`);
  return result;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

for (const name of presets) {
  test(`orientation independence: ${name} at 1920x1080 vs 1080x1920`, async ({ browser }) => {
    test.setTimeout(240_000);
    const q = (w: number, h: number) => `mode=lum&frames=120&count=${COUNT}&width=${w}&height=${h}&preset=${encodeURIComponent(name)}`;
    const land = await runHarness(browser, q(1920, 1080));
    const port = await runHarness(browser, q(1080, 1920));
    // Last second (60 frames) covers two beats of the mapped audio.
    const lumL = mean(land.luma.slice(-60));
    const lumP = mean(port.luma.slice(-60));
    const clipL = mean(land.clipped.slice(-60)) * 100;
    const clipP = mean(port.clipped.slice(-60)) * 100;
    const p99L = mean(land.litP99.slice(-60));
    const p99P = mean(port.litP99.slice(-60));
    // A 16:9 source contained in 9:16 covers (9/16)^2 of the frame area that it covers in 16:9,
    // so equal-looking output has frame-mean luma lower by that factor.
    const area = (1080 / 1920) ** 2;
    const ratio = lumP / area / lumL;
    console.log(
      `[orientation] ${name}: landscape luma ${lumL.toFixed(2)} clipped ${clipL.toFixed(3)}% | ` +
        `portrait luma ${lumP.toFixed(2)} clipped ${clipP.toFixed(3)}% | portrait luma per image area / landscape ${ratio.toFixed(2)} | ` +
        `lit p99 ${p99L.toFixed(1)} vs ${p99P.toFixed(1)}`,
    );
    expect(lumL).toBeGreaterThan(2);
    expect(Math.abs(p99P / p99L - 1)).toBeLessThan(0.2);
    expect(clipP).toBeLessThanOrEqual(clipL + 0.1);
    expect(Math.abs(ratio - 1)).toBeLessThan(0.25);
  });
}
