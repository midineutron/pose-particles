import { expect, test } from '@playwright/test';
import type { TestRenderOptions } from '../../src/app/testHooks';
import { openApp } from './app-helpers';

/**
 * Review MAJOR 5: while an offline render runs, Preview / Live may not start a
 * second WebGPU device, rAF loop and pose worker. The mode buttons are
 * disabled and applyMode refuses; both come back when the render ends.
 */
type Pp = {
  render(o: TestRenderOptions): Promise<unknown>;
  applyMode(m: string): Promise<void>;
  engine: { state: string };
};
type Shell = { mode: string; setMode(m: string): boolean };
type W = Window & { __pp: Pp; __app: Shell; __done?: boolean };

test('mode switching is disabled while an offline render runs', async ({ page }) => {
  test.setTimeout(120_000);
  const logs: string[] = [];
  await openApp(page, logs);
  await page.click('#modes button[data-mode="offline"]');
  await page.evaluate(() => {
    const w = window as unknown as W;
    void w.__pp
      .render({ synthSeconds: 20, videoUrl: null, output: '1280x720p60', count: 20_000, target: 'memory' })
      .finally(() => (w.__done = true));
  });
  await expect(page.locator('#modes button[data-mode="preview"]')).toBeDisabled({ timeout: 20_000 });
  await expect(page.locator('#modes button[data-mode="live"]')).toBeDisabled();

  // Neither the shell nor a direct applyMode lets a real-time mode start.
  const during = await page.evaluate(async () => {
    const w = window as unknown as W;
    const accepted = w.__app.setMode('preview');
    await w.__pp.applyMode('live');
    await new Promise((r) => setTimeout(r, 300));
    return { accepted, mode: w.__app.mode, engine: w.__pp.engine.state, done: w.__done === true };
  });
  expect(during).toEqual({ accepted: false, mode: 'offline', engine: 'stopped', done: false });

  await page.waitForFunction(() => (window as unknown as W).__done === true, null, { timeout: 90_000 });
  await expect(page.locator('#modes button[data-mode="preview"]')).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as W).__app.setMode('live'))).toBe(true);
  expect(logs.filter((l) => l.startsWith('[pageerror]'))).toEqual([]);
});
