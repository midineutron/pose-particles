import { expect, test, type Page } from '@playwright/test';
import { ensurePersonVideo, openApp } from './app-helpers';
import { ensureSyncFixtures } from './offline-helpers';

/**
 * Preview mode: the uploaded song + video play in real time through the live
 * engine, with features looked up in the OFFLINE pre-pass by audio position
 * and musical time from the manual BPM. Not frame-exact, so checks use
 * tolerances of a few frames.
 */
interface Tick {
  frame: number;
  songTime: number;
  onset: number;
  barPhase: number;
  present: boolean;
}

const pp = <T>(page: Page, body: string) => page.evaluate(`(async (pp) => { ${body} })(window.__pp)`) as Promise<T>;

async function playUntil(page: Page, from: number, until: number): Promise<Tick[]> {
  await pp(page, `pp.media.seek(${from}); pp.ticks.start();`);
  await page.click('#play'); // user gesture for audio playback
  await page.waitForFunction((t) => (window as unknown as { __pp: { media: { songTime: number } } }).__pp.media.songTime >= t, until, { timeout: 20_000 });
  await page.click('#play');
  return pp<Tick[]>(page, 'return pp.ticks.stop();');
}

test('preview: pre-pass features by audio time, manual-BPM phase, no body before the offset video start', async ({ page }) => {
  test.setTimeout(180_000);
  const video = await ensurePersonVideo(3);
  test.skip(!video, 'person fixture unavailable (offline?)');
  const fx = ensureSyncFixtures();
  await openApp(page);
  await pp(page, `
    pp.media.setSong(await (await fetch('${fx.click}')).blob(), 'click.wav');
    pp.media.setVideo(await (await fetch('${video}')).blob(), 'person.mp4');
    pp.media.setOffset(1000);
  `);
  await page.click('#modes button[data-mode="preview"]');
  await expect.poll(() => pp<string>(page, 'return pp.engine.state;'), { timeout: 30_000 }).toBe('running');
  expect(await pp(page, 'return pp.engine.currentConfig.count;')).toBe(100_000);

  // Warm up: the pose model loads on the first video frame (download + init, 1-3 s on a fresh context),
  // so play inside the video once until a detection lands; the measured pass below then sees steady-state latency.
  await pp(page, `pp.media.seek(1.2);`);
  await page.click('#play');
  await expect.poll(() => pp<number>(page, 'return pp.tracker.stats.detections;'), { timeout: 30_000 }).toBeGreaterThan(0);
  await page.click('#play');

  // Video delayed by 1 s: no body before song time 1.0, a body (async pose) after it.
  const a = await playUntil(page, 0, 2.2);
  expect(a.length).toBeGreaterThan(60);
  expect(a.filter((t) => t.songTime < 0.98).every((t) => !t.present)).toBe(true);
  expect(a.filter((t) => t.songTime > 1.6).some((t) => t.present)).toBe(true);
  // Musical time follows the audio position (120 BPM, 4/4, downbeat at 0).
  for (const t of a.filter((x) => x.songTime > 0.1)) {
    const expected = ((t.songTime * 2) % 4) / 4;
    const d = Math.abs(t.barPhase - expected);
    expect(Math.min(d, 1 - d)).toBeLessThan(0.02);
  }

  // The click at 5.000 s: the onset feature (from the offline pre-pass) peaks at audio time 5.0.
  const b = await playUntil(page, 4.6, 5.4);
  const peak = b.reduce((m, t) => (t.onset > m.onset ? t : m), b[0]!);
  console.log(`[preview] onset peak ${peak.onset.toFixed(2)} at song time ${peak.songTime.toFixed(3)} s`);
  expect(peak.onset).toBeGreaterThan(0.5);
  expect(Math.abs(peak.songTime - 5.0)).toBeLessThan(0.05);
  expect(b.filter((t) => t.songTime < 4.95).every((t) => t.onset < 0.1)).toBe(true);
});
