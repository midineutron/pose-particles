import { expect, test, type Browser } from '@playwright/test';
import type { HarnessResult } from '../../src/dev/harness';

/**
 * Acceptance criterion 1 infrastructure: render N frames twice in fresh
 * browser contexts and require identical per-frame SHA-256 hashes.
 */
const QUERY = process.env.HARNESS_QUERY ?? 'frames=60&count=20000&width=320&height=180&seed=7';

async function runHarness(browser: Browser, query: string): Promise<HarnessResult> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const logs: string[] = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  await page.goto(`/harness.html?${query}`);
  await page.waitForFunction(() => window.__harness !== undefined, null, { timeout: 90_000 });
  const result = (await page.evaluate(() => window.__harness)) as HarnessResult;
  await context.close();
  if (!result.ok) throw new Error(`harness failed: ${result.error}\n${logs.join('\n')}`);
  return result;
}

test('same inputs produce identical frame hashes across runs', async ({ browser }) => {
  const a = await runHarness(browser, QUERY);
  const b = await runHarness(browser, QUERY);
  console.log(`adapter: ${a.adapter}; frames: ${a.hashes.length}; non-blank: ${a.nonBlankFrames}`);
  const frames = Number(new URLSearchParams(QUERY).get('frames'));
  expect(a.hashes).toHaveLength(frames);
  expect(a.nonBlankFrames).toBe(frames);
  // The scene must actually change over time, or identical hashes prove nothing.
  expect(new Set(a.hashes).size).toBeGreaterThan(frames * 0.8);
  expect(b.hashes).toEqual(a.hashes);
});

test('a different seed produces different frames', async ({ browser }) => {
  const a = await runHarness(browser, QUERY);
  const b = await runHarness(browser, QUERY.replace('seed=7', 'seed=8'));
  expect(b.hashes[0]).not.toBe(a.hashes[0]);
});

test('negative control: Math.random in the sim is caught', async ({ browser }) => {
  const q = `${QUERY}&probe=random`;
  const a = await runHarness(browser, q);
  const b = await runHarness(browser, q);
  expect(b.hashes).not.toEqual(a.hashes);
});
