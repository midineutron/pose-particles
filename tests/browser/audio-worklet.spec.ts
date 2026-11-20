import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    /** Defined by dev/audio.ts. */
    audioSelfTest: () => Promise<Record<string, unknown>>;
  }
}

/**
 * Real Chrome: decodeAudioData -> offline pre-pass puts the 5.000 s click's
 * onset peak in frame 150 (30 fps) / 300 (60 fps), and the AudioWorklet live
 * analyzer loads, runs the shared DSP and posts one result per hop.
 */
test('audio: browser decode pre-pass onset frame and live worklet', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/dev/audio.html');
  await page.waitForFunction(() => typeof window.audioSelfTest === 'function');
  const r = await page.evaluate(() => window.audioSelfTest());
  expect(errors).toEqual([]);
  expect(r.frames30).toBe(300);
  expect(r.frames60).toBe(600);
  expect(r.peak30).toBe(150);
  expect(r.peak60).toBe(300);
  expect(r.liveMode).toBe('worklet');
  // 2 s at 60 hops/s.
  expect(r.liveHops).toBe(120);
  expect(r.liveLoudness as number).toBeGreaterThan(0);
});
