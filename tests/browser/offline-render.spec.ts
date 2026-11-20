import { expect, test } from '@playwright/test';
import { ensureSyncFixtures, ffprobe, firstLoudSample, openPage, render, saveOutput, whiteFrames } from './offline-helpers';

/**
 * Offline render acceptance (real Chrome WebCodecs + mediabunny, checked with ffprobe/ffmpeg):
 * criterion 2 (frame count + A/V durations), 3 (sync fixture), 8 (codecs for all presets).
 */
const SR = 48_000;
const SONG_SAMPLES = 10 * SR; // fixture WAV is 10.000 s

let fx: ReturnType<typeof ensureSyncFixtures>;
test.beforeAll(() => {
  fx = ensureSyncFixtures();
});

test.describe.configure({ timeout: 300_000 });

/** Render the sync fixture, save it and return where the flash and click landed (output frame indices). */
async function syncRun(
  page: import('@playwright/test').Page,
  o: { fps: number; offsetMs: number; song: string; tsShiftFrames?: number; name: string },
) {
  const r = await render(page, {
    videoUrl: fx.video,
    songUrl: o.song,
    width: 1920,
    height: 1080,
    fps: o.fps,
    offsetMs: o.offsetMs,
    target: 'opfs',
    name: o.name,
    tsShiftFrames: o.tsShiftFrames,
  });
  expect(r.error).toBeUndefined();
  const path = await saveOutput(page, o.name, r.bytes, o.name);
  const click = firstLoudSample(path, SR);
  return { r, path, white: whiteFrames(path, o.fps), clickFrame: Math.floor((click * o.fps) / SR) };
}

test('criterion 2 + 3: frame count, A/V duration, flash and click on the same frame (offset 0)', async ({ page }) => {
  await openPage(page);
  const fps = 60;
  const { r, path, white, clickFrame } = await syncRun(page, { fps, offsetMs: 0, song: fx.click, name: 'sync-60.mp4' });

  const expected = Math.ceil((SONG_SAMPLES * fps) / SR);
  expect(r.frames).toBe(expected);
  const [v, a] = [ffprobe(path).find((s) => s.codec_type === 'video')!, ffprobe(path).find((s) => s.codec_type === 'audio')!];
  expect(Number(v.nb_frames)).toBe(expected);
  console.log(`video ${v.duration}s / audio ${a.duration}s, start ${v.start_time}/${a.start_time}`);
  expect(Math.abs(Number(v.duration) - Number(a.duration))).toBeLessThanOrEqual(1 / fps + 1e-6);

  // Pre-encode: the flash reached the sim exactly on frame 300 (source 30 fps -> output 60 fps, both 5.000 s).
  expect(r.flashFrames).toEqual([300, 301]);
  // Encoded: first white frame and the click land in the same output frame.
  expect(white[0]).toBe(300);
  expect(clickFrame).toBe(300);
  expect(r.framesOpen).toBe(0);
});

test('criterion 3 with a non-zero offset: video delayed 200 ms, click at 5.200 s', async ({ page }) => {
  await openPage(page);
  const { r, white, clickFrame } = await syncRun(page, { fps: 30, offsetMs: 200, song: fx.clickShifted, name: 'sync-off.mp4' });
  expect(r.flashFrames).toEqual([156]);
  expect(white).toEqual([156]);
  expect(clickFrame).toBe(156);
});

test('teeth: off-by-one encode timestamps break sync', async ({ page }) => {
  await openPage(page);
  const { white, clickFrame } = await syncRun(page, { fps: 60, offsetMs: 0, song: fx.click, tsShiftFrames: 1, name: 'sync-bad.mp4' });
  expect(white[0]).not.toBe(clickFrame);
});

test('teeth: wrong offset sign breaks sync', async ({ page }) => {
  await openPage(page);
  const { r } = await syncRun(page, { fps: 30, offsetMs: -200, song: fx.clickShifted, name: 'sync-bad2.mp4' });
  expect(r.flashFrames).not.toEqual([156]);
});

for (const [width, height, fps] of [
  [1920, 1080, 30],
  [1920, 1080, 60],
  [1080, 1920, 30],
  [1080, 1920, 60],
] as const) {
  test(`criterion 8: ${width}x${height}@${fps} -> h264 High yuv420p + aac`, async ({ page }) => {
    await openPage(page);
    const name = `preset-${width}x${height}-${fps}.mp4`;
    const r = await render(page, { videoUrl: fx.video, synthSeconds: 3, width, height, fps, target: 'opfs', name });
    expect(r.error).toBeUndefined();
    const path = await saveOutput(page, name, r.bytes, name);
    const streams = ffprobe(path);
    const v = streams.find((s) => s.codec_type === 'video')!;
    const a = streams.find((s) => s.codec_type === 'audio')!;
    expect(v.codec_name).toBe('h264');
    expect(v.profile).toBe('High');
    expect(v.pix_fmt).toBe('yuv420p');
    expect([v.width, v.height]).toEqual([width, height]);
    expect(Number(v.nb_frames)).toBe(3 * fps);
    expect(a.codec_name).toBe('aac');
    expect(Number(a.sample_rate)).toBe(48_000);
    expect(Math.abs(Number(v.duration) - Number(a.duration))).toBeLessThanOrEqual(1 / fps + 1e-6);
    console.log(`${name}: ${r.codec}, ${r.renderFps.toFixed(1)} fps render, ${(r.bytes / 1e6).toFixed(1)} MB`);
  });
}

test('cancel aborts the encoders and removes the partial file', async ({ page }) => {
  await openPage(page);
  const name = 'cancel.mp4';
  const r = await render(page, { videoUrl: fx.video, synthSeconds: 10, width: 1920, height: 1080, fps: 60, target: 'opfs', name, cancelAfter: 120 });
  expect(r.cancelled).toBe(true);
  expect(r.framesOpen).toBe(0);
  expect(await page.evaluate((n) => window.__offline!.size(n), name)).toBeNull();
});

test('loop mode wraps the source; hold mode keeps the last frame', async ({ page }) => {
  await openPage(page);
  // 10 s source, 12 s song: hold -> flash once at 5 s; loop -> again at 15 s is past the end, so use a 16 s song.
  const hold = await render(page, { videoUrl: fx.video, synthSeconds: 16, width: 320, height: 180, fps: 30, target: 'memory' });
  const loop = await render(page, { videoUrl: fx.video, synthSeconds: 16, width: 320, height: 180, fps: 30, target: 'memory', endMode: 'loop' });
  expect(hold.flashFrames).toEqual([150]);
  expect(loop.flashFrames).toEqual([150, 450]);
  expect(loop.framesOpen).toBe(0);
});

test('criterion 3 with an AAC .m4a song: priming is trimmed, the click lands on the same frame as the WAV', async ({ page }) => {
  await openPage(page);
  const { r, white, clickFrame } = await syncRun(page, { fps: 60, offsetMs: 0, song: fx.clickM4a, name: 'sync-m4a.mp4' });
  // Same length as the WAV render: the encoder padding is cut at the edit-list duration.
  expect(r.frames).toBe(Math.ceil((SONG_SAMPLES * 60) / SR));
  expect(r.flashFrames).toEqual([300, 301]);
  expect(white[0]).toBe(300);
  expect(clickFrame).toBe(300);
});

/** Write bytes to an OPFS file (stands in for a file the user picked to overwrite). */
async function writeOpfs(page: import('@playwright/test').Page, name: string, text: string): Promise<void> {
  await page.evaluate(
    async ([n, t]) => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle(n, { create: true });
      const w = await h.createWritable();
      await w.write(t);
      await w.close();
    },
    [name, text] as const,
  );
}

const readOpfs = (page: import('@playwright/test').Page, name: string) =>
  page.evaluate(async (n) => (await (await (await navigator.storage.getDirectory()).getFileHandle(n)).getFile()).text(), name);

test('cancel keeps the previous content of an existing file the user chose to overwrite', async ({ page }) => {
  await openPage(page);
  const name = 'existing.mp4';
  await writeOpfs(page, name, 'previous render, keep me');
  const r = await render(page, { videoUrl: fx.video, synthSeconds: 10, width: 640, height: 360, fps: 30, target: 'opfs', name, cancelAfter: 60 });
  expect(r.cancelled).toBe(true);
  expect(await readOpfs(page, name)).toBe('previous render, keep me');
  await page.evaluate((n) => window.__offline!.remove(n), name);
});

test('a sink that fails in begin() leaves no partial file and keeps an existing one', async ({ page }) => {
  await openPage(page);
  // No H.264 level fits 1080p at 4000 fps: Mp4EncoderSink.begin throws after the writable is open.
  const bad = { videoUrl: null, synthSeconds: 0.1, width: 1920, height: 1080, fps: 4000, target: 'opfs' as const };
  const r = await render(page, { ...bad, name: 'begin-fail.mp4' });
  expect(r.error).toMatch(/no H\.264 level fits/);
  expect(await page.evaluate((n) => window.__offline!.size(n), 'begin-fail.mp4')).toBeNull();

  await writeOpfs(page, 'begin-fail-existing.mp4', 'keep');
  const r2 = await render(page, { ...bad, name: 'begin-fail-existing.mp4' });
  expect(r2.error).toMatch(/no H\.264 level fits/);
  expect(await readOpfs(page, 'begin-fail-existing.mp4')).toBe('keep');
  await page.evaluate((n) => window.__offline!.remove(n), 'begin-fail-existing.mp4');
});
