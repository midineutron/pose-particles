import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { appRender, ensurePersonVideo, openApp } from './app-helpers';

/**
 * The AudioWorklet and the pose worker load and run from the production
 * bundle. Run against the build with:  PW_PREVIEW=1 npx playwright test app-build
 * (also passes on the dev server). Fixture media is served through page.route
 * because vite preview only serves dist/.
 */
test('production bundle: app boots, AudioWorklet analyzer and pose worker run', async ({ page }) => {
  test.setTimeout(180_000);
  const video = await ensurePersonVideo(3);
  test.skip(!video, 'person fixture unavailable (offline?)');
  await page.route('**/__fixture/person.mp4', (r) => r.fulfill({ body: readFileSync(video!.slice(1)), contentType: 'video/mp4' }));
  const logs: string[] = [];
  await openApp(page, logs);

  // AudioWorklet from the bundle (?worker&url asset), not the ScriptProcessor fallback.
  const audio = await page.evaluate(async () => {
    const pp = (window as unknown as { __pp: { audioIn: { startOscillator(): Promise<void>; mode: string; analyzer: { source: { hopCount: number } } | null } } }).__pp;
    await pp.audioIn.startOscillator();
    await new Promise((r) => setTimeout(r, 500));
    return { mode: pp.audioIn.mode, hops: pp.audioIn.analyzer?.source.hopCount ?? 0 };
  });
  expect(audio.mode).toBe('worklet');
  expect(audio.hops).toBeGreaterThan(10);

  // Pose worker from the bundle: a short real-pipeline render detects the person.
  const r = await appRender(page, {
    synthSeconds: 0.5,
    videoUrl: '/__fixture/person.mp4',
    output: '640x360p30',
    count: 20_000,
    target: 'memory',
    recordFrames: true,
    clearCache: true,
  });
  expect(r.inferenceCalls).toBe(15);
  expect(r.present.every((p) => p === 1)).toBe(true);
  expect(logs.filter((l) => l.startsWith('[pageerror]'))).toEqual([]);
});
