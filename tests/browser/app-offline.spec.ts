import { expect, test, type Page } from '@playwright/test';
import type { Preset } from '../../src/core';
import type { AppShell } from '../../src/ui';
import { appRender, ensurePersonVideo, openApp, saveAppOutput } from './app-helpers';
import { ensureSyncFixtures, ffprobe, firstLoudSample } from './offline-helpers';

/**
 * End-to-end acceptance through the real app pipeline (src/app/offlineProject.ts):
 * real audio pre-pass, MediaPipe pose worker + IndexedDB cache, PoseParticleSim,
 * mapping, WebCodecs + MP4. Hashes are SHA-256 of sim.readPixels() before encode.
 * Needs network for the MediaPipe wasm + model (CDN); skips when unreachable.
 */

type Win = Window & { __app?: AppShell };

const OUT = '1080p30';
const COUNT = 100_000;
let personVideo: string | null = null;

test.beforeAll(async () => {
  personVideo = await ensurePersonVideo(3);
});

async function loadBuiltin(page: Page, name: string): Promise<void> {
  await page.evaluate(async (n) => {
    const { BUILTIN_PRESETS } = (await import('/src/mapping/index.ts' as string)) as { BUILTIN_PRESETS: Preset[] };
    (window as Win).__app!.presetPanel.load(BUILTIN_PRESETS.find((p) => p.name === n)!);
  }, name);
}

test('criteria 1, 6, 7 end-to-end: deterministic hashes, cached pose, preset round-trip', async ({ page }) => {
  test.skip(!personVideo, 'person fixture image unavailable (offline?)');
  test.setTimeout(600_000);
  const logs: string[] = [];
  await openApp(page, logs);
  await loadBuiltin(page, 'Pulse (builtin)');
  const base = { synthSeconds: 2, videoUrl: personVideo, output: OUT, count: COUNT, target: 'memory' as const, hashFrames: true };

  // Run 1: cold pose cache -> one inference per source frame.
  const r1 = await appRender(page, { ...base, clearCache: true });
  expect(r1.frames).toBe(60);
  expect(r1.inferenceCalls).toBe(60); // pre-pass: 30 fps source, 2 s needed: once per source frame
  expect(r1.hashes).toHaveLength(60);
  expect(new Set(r1.hashes).size).toBeGreaterThan(50); // frames actually change

  // Criterion 1: same clip + preset again -> identical per-frame pre-encode hashes.
  const r2 = await appRender(page, base);
  expect(r2.hashes).toEqual(r1.hashes);
  expect(r2.inferenceCalls).toBe(0);

  // Teeth: a Math.random() perturbation of the features must break equality.
  const probe = await appRender(page, { ...base, probeRandom: true });
  expect(probe.hashes).not.toEqual(r1.hashes);

  // Criterion 6: a different preset reuses the pose cache -> zero inference calls.
  await loadBuiltin(page, 'Drift (builtin)');
  const r3 = await appRender(page, base);
  expect(r3.inferenceCalls).toBe(0);
  expect(r3.cacheHits).toBe(60);
  expect(r3.hashes).not.toEqual(r1.hashes);

  // Criterion 7: save -> reload page -> load -> render reproduces the criterion-1 hashes.
  await loadBuiltin(page, 'Pulse (builtin)');
  await page.evaluate(() => {
    const app = (window as Win).__app!;
    app.store.preset.name = 'e2e-c7';
    app.library.save(app.store.snapshot());
  });
  await page.reload();
  await page.waitForFunction(() => (window as { __pp?: unknown }).__pp !== undefined);
  await page.evaluate(() => {
    const app = (window as Win).__app!;
    const r = app.library.load('e2e-c7');
    if (!r.ok) throw new Error(r.errors.join());
    app.presetPanel.load(r.preset);
  });
  const r4 = await appRender(page, base);
  expect(r4.inferenceCalls).toBe(0); // IndexedDB cache survives the reload
  expect(r4.hashes).toEqual(r1.hashes);

  // Teeth for 7: a lossy round-trip (one param nudged) does not reproduce the hashes.
  await page.evaluate(() => {
    const app = (window as Win).__app!;
    app.store.preset.params['particles.spring'] = (app.store.preset.params['particles.spring'] ?? 60) + 1;
  });
  const lossy = await appRender(page, base);
  expect(lossy.hashes).not.toEqual(r1.hashes);
  expect(logs.filter((l) => l.startsWith('[pageerror]'))).toEqual([]);
});

test('criteria 2, 3, 8 through the app pipeline: sync fixture at 1080p30', async ({ page }) => {
  test.setTimeout(600_000);
  const fx = ensureSyncFixtures();
  await openApp(page);
  await loadBuiltin(page, 'Pulse (builtin)');
  const fps = 30;
  const r = await appRender(page, {
    songUrl: fx.click,
    videoUrl: fx.video,
    output: '1080p30',
    count: COUNT,
    target: 'opfs',
    name: 'app-sync-1080p30.mp4',
    recordFrames: true,
  });
  // Criterion 2: frame count = ceil(audio duration * fps) (10 s @ 48 kHz).
  expect(r.frames).toBe(Math.ceil((10 * 48_000 * fps) / 48_000));
  // Pose pre-pass: once per source frame (30 fps source, 10 s) on a cold cache, or nothing; the
  // render then reads every source frame from the cache.
  expect([0, 300]).toContain(r.inferenceCalls);
  expect(r.cacheHits).toBe(300);

  const path = await saveAppOutput(page, 'app-sync-1080p30.mp4', r.bytes, 'app-sync-1080p30.mp4');
  const streams = ffprobe(path);
  const v = streams.find((s) => s.codec_type === 'video')!;
  const a = streams.find((s) => s.codec_type === 'audio')!;
  expect(Number(v.nb_frames)).toBe(r.frames);
  expect(Math.abs(Number(v.duration) - Number(a.duration))).toBeLessThanOrEqual(1 / fps + 1e-6);
  // Criterion 8 (1080p30): H.264 High yuv420p + AAC.
  expect([v.codec_name, v.profile, v.pix_fmt, v.width, v.height]).toEqual(['h264', 'High', 'yuv420p', 1920, 1080]);
  expect(a.codec_name).toBe('aac');

  // Criterion 3: the 5.000 s source frame (the flash) is shown on output frame 150, the frame
  // whose audio holds the click: the onset feature peaks there and the encoded audio click
  // starts inside it.
  const flashFrame = r.poseTs.findIndex((ts) => ts >= 5_000_000);
  expect(r.poseTs[flashFrame]).toBe(5_000_000);
  expect(flashFrame).toBe(150);
  const onsetPeak = r.onset.indexOf(Math.max(...r.onset));
  expect(onsetPeak).toBe(150);
  const clickFrame = Math.floor((firstLoudSample(path, 48_000) * fps) / 48_000);
  expect(clickFrame).toBe(150);
});

test('criterion 8 through the app pipeline: 1080x1920 @ 60 with a body', async ({ page }) => {
  test.skip(!personVideo, 'person fixture image unavailable (offline?)');
  test.setTimeout(300_000);
  await openApp(page);
  const r = await appRender(page, { synthSeconds: 2, videoUrl: personVideo, output: '1080x1920p60', count: COUNT, target: 'memory' });
  expect(r.frames).toBe(120);
  expect(r.detectCalls).toBe(60); // 60 fps output, 30 fps source: pose once per source frame
  const path = await saveAppOutput(page, null, r.bytes, 'app-portrait-60.mp4');
  const streams = ffprobe(path);
  const v = streams.find((s) => s.codec_type === 'video')!;
  const a = streams.find((s) => s.codec_type === 'audio')!;
  expect([v.codec_name, v.profile, v.pix_fmt, v.width, v.height]).toEqual(['h264', 'High', 'yuv420p', 1080, 1920]);
  expect(Number(v.nb_frames)).toBe(120);
  expect(a.codec_name).toBe('aac');
  expect(Math.abs(Number(v.duration) - Number(a.duration))).toBeLessThanOrEqual(1 / 60 + 1e-6);
});
