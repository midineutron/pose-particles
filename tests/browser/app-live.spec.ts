import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { ensurePersonY4m, openApp } from './app-helpers';

/**
 * Live smoke test through the real app: Chrome's fake camera playing a clip
 * with a person (Y4M), the test oscillator into the AudioWorklet analyzer,
 * synthetic 24 PPQN MIDI clock ticks into MidiClockSource. 1920x1080,
 * 100k particles, async MediaPipe pose.
 *
 * LIVE_SECONDS (default 10) sets the measured run; LIVE_SECONDS=300 is the
 * criterion 9 run (p99 frame time < 16.7 ms over 5 minutes).
 * Frame time = tick start -> GPU work done for that frame.
 */
const SECONDS = Number(process.env.LIVE_SECONDS ?? 10);
const PORT = Number(process.env.PW_PORT ?? 5199);

let browser: Browser | null = null;
let y4m: string | null = null;

test.beforeAll(async () => {
  y4m = await ensurePersonY4m(4);
  if (!y4m) return;
  browser = await chromium.launch({
    ...(existsSync('/Applications/Google Chrome.app') ? { channel: 'chrome' } : {}),
    headless: process.env.PW_HEADED !== '1',
    args: [
      '--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${y4m}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
});

test.afterAll(async () => {
  await browser?.close();
});

interface LiveStats {
  state: string;
  frameIndex: number;
  frames: number;
  p50: number;
  p99: number;
  max: number;
  intervalP50: number;
  intervalP99: number;
  skippedTicks: number;
  recoveries: number;
  lastRecoveryMs: number | null;
  poseRate: number;
  poseDetections: number;
  poseMs: number;
  posePresent: boolean;
  poseError: string | null;
  poseRestarts: number;
  camera: string;
  cameraReconnects: number;
  audio: string;
  bpm: number;
  clock: string;
  config: { width: number; height: number; count: number } | null;
}

type Live = {
  start(o: { audio: string }): Promise<void>;
  stats(): LiveStats;
  resetStats(): void;
  injectMidiClock(bpm: number): void;
  simulateDeviceLost(): void;
  simulateCameraLoss(): void;
};
const live = <T>(page: Page, fn: (l: Live) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(window.__pp.live)`) as Promise<T>;
const stats = (page: Page) => live(page, (l) => l.stats());

test('live: 1080p 100k with camera pose, audio, MIDI; recovers from device loss and camera loss', async () => {
  test.skip(!browser, 'person fixture unavailable (offline?)');
  test.setTimeout(120_000 + SECONDS * 2000);
  const page = await browser!.newPage({ baseURL: `http://localhost:${PORT}` });
  const logs: string[] = [];
  await openApp(page, logs);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForFunction(() => (window as { __pp?: unknown }).__pp !== undefined);
  await page.click('#modes button[data-mode="live"]');
  await live(page, (l) => l.start({ audio: 'oscillator' }));
  await live(page, (l) => l.injectMidiClock(120));

  // Pose model load (first run downloads it) + first detections on the fake camera.
  await expect.poll(async () => (await stats(page)).posePresent, { timeout: 60_000 }).toBe(true);
  let s = await stats(page);
  expect(s.camera).toBe('ok');
  expect(s.audio).toBe('worklet');
  expect(s.config).toMatchObject({ width: 1920, height: 1080, count: 100_000 });

  // Measured run.
  await live(page, (l) => l.resetStats());
  await page.waitForTimeout(SECONDS * 1000);
  s = await stats(page);
  console.log(
    `[live ${SECONDS}s 1920x1080 100k] frames ${s.frames}  frame time p50 ${s.p50.toFixed(2)} ms  p99 ${s.p99.toFixed(2)} ms  max ${s.max.toFixed(1)} ms  ` +
      `step interval p50 ${s.intervalP50.toFixed(2)} p99 ${s.intervalP99.toFixed(2)} ms  skipped ticks ${s.skippedTicks}  ` +
      `pose ${s.poseRate}/s ${s.poseMs.toFixed(1)} ms  MIDI ${s.bpm.toFixed(2)} BPM (${s.clock})`,
  );
  expect(s.frames).toBeGreaterThan(SECONDS * 60 * 0.9);
  expect(s.p99).toBeLessThan(16.7); // criterion 9 (5 min with LIVE_SECONDS=300)
  expect(s.poseRate).toBeGreaterThan(5);
  expect(s.clock).toBe('ok');
  expect(Math.abs(s.bpm - 120)).toBeLessThan(0.5);

  // Device lost: rebuild renderer + sim and keep rendering within 2 s.
  const before = s.frameIndex;
  await live(page, (l) => l.simulateDeviceLost());
  await expect.poll(async () => (await stats(page)).recoveries, { timeout: 5_000 }).toBe(1);
  await expect.poll(async () => (await stats(page)).lastRecoveryMs, { timeout: 5_000 }).not.toBeNull();
  s = await stats(page);
  console.log(`[live] device lost -> first rebuilt frame in ${s.lastRecoveryMs!.toFixed(0)} ms`);
  expect(s.lastRecoveryMs!).toBeLessThan(2000);
  expect(s.state).toBe('running');
  const f1 = s.frameIndex;
  await page.waitForTimeout(500);
  expect((await stats(page)).frameIndex).toBeGreaterThan(Math.max(before, f1));
  // The pose worker is rebuilt with the engine (its GL context may be gone too) and detects again.
  expect(s.poseRestarts).toBe(1);
  const d0 = s.poseDetections;
  await expect.poll(async () => (await stats(page)).poseDetections, { timeout: 20_000 }).toBeGreaterThan(d0 + 5);

  // Camera lost: hold the last pose, keep rendering, reconnect when the device is back.
  await live(page, (l) => l.simulateCameraLoss());
  await expect.poll(async () => (await stats(page)).camera, { timeout: 3_000 }).not.toBe('ok');
  s = await stats(page);
  expect(s.posePresent).toBe(true); // held
  const f2 = s.frameIndex;
  await expect.poll(async () => (await stats(page)).camera, { timeout: 10_000 }).toBe('ok');
  s = await stats(page);
  expect(s.cameraReconnects).toBe(1);
  expect(s.frameIndex).toBeGreaterThan(f2);
  const detections = s.poseDetections;
  await expect.poll(async () => (await stats(page)).poseDetections, { timeout: 10_000 }).toBeGreaterThan(detections);

  expect(logs.filter((l) => l.startsWith('[pageerror]'))).toEqual([]);
  await page.close();
});

test('live: downbeat key resets bar phase, MIDI dropout holds BPM with a warning', async () => {
  test.skip(!browser, 'person fixture unavailable (offline?)');
  test.setTimeout(120_000);
  const page = await browser!.newPage({ baseURL: `http://localhost:${PORT}` });
  await openApp(page);
  await page.click('#modes button[data-mode="live"]');
  await live(page, (l) => l.start({ audio: 'none' }));
  await live(page, (l) => l.injectMidiClock(126));
  await expect.poll(async () => (await stats(page)).clock, { timeout: 10_000 }).toBe('ok');
  await page.waitForTimeout(1500);

  // Record musical time on every engine tick around a Space press, and the last stepped frame when the key lands
  // (this listener is registered after the app's, so the reset has already been requested).
  type Pp = { engine: { frameIndex: number }; ticks: { start(): void; stop(): { frame: number; barPhase: number; beat: number }[] } };
  await page.evaluate(() => {
    const w = window as unknown as { __pp: Pp; __keyFrame: number };
    w.__pp.ticks.start();
    document.addEventListener('keydown', (e) => {
      if (e.key === ' ') w.__keyFrame = w.__pp.engine.frameIndex;
    });
  });
  await page.waitForTimeout(300);
  await page.keyboard.press('Space');
  await page.waitForTimeout(300);
  const { ticks, keyFrame } = await page.evaluate(() => {
    const w = window as unknown as { __pp: Pp; __keyFrame: number };
    return { ticks: w.__pp.ticks.stop(), keyFrame: w.__keyFrame };
  });
  // Criterion 11: the first frame stepped after the key press has bar phase exactly 0.
  const next = ticks.findIndex((t) => t.frame > keyFrame);
  expect(next).toBeGreaterThan(0);
  expect(ticks[next - 1]!.barPhase).toBeGreaterThan(0);
  expect(ticks[next]!.barPhase).toBe(0);
  expect(ticks[next]!.beat).toBe(0);
  // Phase never moves backwards except at the reset.
  for (let i = 1; i < ticks.length; i++) if (i !== next) expect(ticks[i]!.beat).toBeGreaterThanOrEqual(ticks[i - 1]!.beat);

  await page.evaluate(() => (window as unknown as { __pp: { live: { stopMidiClock(): void } } }).__pp.live.stopMidiClock());
  await expect.poll(async () => (await stats(page)).clock, { timeout: 5_000 }).toBe('holding');
  expect(Math.abs((await stats(page)).bpm - 126)).toBeLessThan(0.5);
  await expect(page.locator('#live-readout')).toContainText('WARNING');
  await page.close();
});
