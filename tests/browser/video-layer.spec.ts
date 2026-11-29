import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AppShell } from '../../src/ui';
import type { TestRenderOptions } from '../../src/app/testHooks';
import { appRender, openApp, saveAppOutput } from './app-helpers';
import { ensureSyncFixtures } from './offline-helpers';

/**
 * Video background layer (post.videoOpacity / videoBlend / videoSaturation).
 * Offline: the decoded source frame under the particles; live: the camera.
 * Uses a synthetic test pattern (no network) and synthetic poses.
 *
 * Pattern (640x360, 30 fps): flat blue, a red marker at image uv [0.1, 0.2] x [0.1, 0.2],
 * a green marker at uv [0.8, 0.9] x [0.75, 0.9], and a white bar along the top edge whose
 * left edge moves with source time: x = 64 + 200 t px.
 */
type Win = Window & { __app?: AppShell };
type RGB = [number, number, number];

const DIR = 'fixtures-out/video-layer';
const W = 640;
const H = 360;
const BLUE: RGB = [0x20, 0x50, 0xa0];
const RED: RGB = [0xe0, 0x20, 0x20];
const GREEN: RGB = [0x20, 0xc0, 0x40];
const WHITE: RGB = [255, 255, 255];
const BLACK: RGB = [0, 0, 0];

function hex(c: RGB): string {
  return `0x${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function ensurePattern(seconds = 2): { mp4: string; y4m: string } {
  mkdirSync(DIR, { recursive: true });
  const mp4 = join(DIR, `pattern-${seconds}s.mp4`);
  const y4m = join(DIR, `pattern-${seconds}s.y4m`);
  if (!existsSync(mp4)) {
    const fc = [
      `[0:v]drawbox=x=${0.1 * W}:y=${0.1 * H}:w=${0.1 * W}:h=${0.1 * H}:color=${hex(RED)}:t=fill`,
      `drawbox=x=${0.8 * W}:y=${0.75 * H}:w=${0.1 * W}:h=${0.15 * H}:color=${hex(GREEN)}:t=fill[bg]`,
      `[bg][1:v]overlay=x='64+200*t':y=0:shortest=1,format=yuv420p`,
    ].join(',').replace('fill[bg],', 'fill[bg];');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=${hex(BLUE)}:s=${W}x${H}:r=30:d=${seconds}`,
      '-f', 'lavfi', '-i', `color=white:s=24x18:r=30:d=${seconds}`,
      '-filter_complex', fc, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-r', '30', mp4,
    ]);
  }
  if (!existsSync(y4m)) execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp4, '-pix_fmt', 'yuv420p', y4m]);
  return { mp4: `/${mp4}`, y4m: join(process.cwd(), y4m) };
}

/** Decoded RGB24 frame `index` of an encoded output. */
function decodeFrame(path: string, index: number, w: number, h: number): Buffer {
  const out = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', path, '-vf', `select=eq(n\\,${index})`, '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { maxBuffer: 64 * 2 ** 20 });
  expect(out.length).toBe(w * h * 3);
  return out;
}

/** Mean colour of a (2r + 1)^2 square around (x, y). */
function sample(buf: Buffer, w: number, x: number, y: number, r = 3): RGB {
  const acc = [0, 0, 0];
  let n = 0;
  for (let j = Math.round(y) - r; j <= Math.round(y) + r; j++) {
    for (let i = Math.round(x) - r; i <= Math.round(x) + r; i++) {
      const o = (j * w + i) * 3;
      for (let c = 0; c < 3; c++) acc[c]! += buf[o + c]!;
      n++;
    }
  }
  return acc.map((v) => Math.round(v / n)) as RGB;
}

function expectNear(a: RGB, b: RGB, tol: number, what: string): void {
  expect(a.every((v, i) => Math.abs(v - b[i]!) <= tol), `${what}: got ${a}, want ${b} +/- ${tol}`).toBe(true);
}

async function setParams(page: Page, params: Record<string, number>): Promise<void> {
  await page.evaluate((p) => {
    const app = (window as Win).__app!;
    for (const k of ['post.videoOpacity', 'post.videoBlend', 'post.videoSaturation']) delete app.store.preset.params[k];
    Object.assign(app.store.preset.params, p);
    app.store.emit('params');
  }, params);
}

/** Image uv -> output pixel, independently of the app: particles/skeleton.ts imageToWorldScale (contain), world -> pixel. */
function imageToPixel(u: number, v: number, outW: number, outH: number, srcAspect = W / H): [number, number] {
  const outAspect = outW / outH;
  const k = srcAspect <= outAspect ? 1 : outAspect / srcAspect;
  const wx = (u - 0.5) * 2 * srcAspect * k;
  const wy = (0.5 - v) * 2 * k;
  return [((wx / outAspect + 1) / 2) * outW, ((1 - wy) / 2) * outH];
}

/** Screenshot of the output canvas as RGB24 (controls should be hidden). */
async function stageShot(page: Page): Promise<{ px: Buffer; w: number; h: number }> {
  const canvas = page.locator('#stage canvas');
  const png = await canvas.screenshot();
  const px = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { input: png, maxBuffer: 64 * 2 ** 20 });
  const box = (await canvas.boundingBox())!;
  const scale = Math.sqrt(px.length / 3 / (box.width * box.height));
  return { px, w: Math.round(box.width * scale), h: Math.round(box.height * scale) };
}

const base = (o: Partial<TestRenderOptions> = {}): TestRenderOptions => ({
  synthSeconds: 2, output: '640x360p30', count: 20_000, target: 'memory', hashFrames: true, syntheticPose: true, ...o,
});

test('videoOpacity 0 is inert; 0.5 is deterministic and differs', async ({ page }) => {
  test.setTimeout(300_000);
  const { mp4 } = ensurePattern();
  const logs: string[] = [];
  await openApp(page, logs);
  await setParams(page, {});
  const a = await appRender(page, base({ videoUrl: mp4 }));
  // Logged so a pre-change baseline can be compared by hand (hashes are machine-specific).
  console.log(`default-params hashes: ${a.hashes.slice(0, 2).join(',')} ... ${a.hashes.at(-1)}`);
  expect(a.hashes).toHaveLength(60);
  expect(new Set(a.hashes).size).toBeGreaterThan(50);
  await setParams(page, { 'post.videoOpacity': 0, 'post.videoBlend': 1, 'post.videoSaturation': 0.3 });
  const b = await appRender(page, base({ videoUrl: mp4 }));
  expect(b.hashes).toEqual(a.hashes);

  await setParams(page, { 'post.videoOpacity': 0.5 });
  const c = await appRender(page, base({ videoUrl: mp4 }));
  const d = await appRender(page, base({ videoUrl: mp4 }));
  expect(c.hashes).toEqual(d.hashes);
  expect(c.hashes).not.toEqual(a.hashes);
  // Blend modes are distinct.
  await setParams(page, { 'post.videoOpacity': 0.5, 'post.videoBlend': 1 });
  const e = await appRender(page, base({ videoUrl: mp4 }));
  expect(e.hashes).not.toEqual(c.hashes);
  expect(logs.filter((l) => l.startsWith('[pageerror]'))).toEqual([]);
});

test('opacity 1: output shows the source frame of each output frame, placed where the sim places the image', async ({ page }) => {
  test.setTimeout(300_000);
  const { mp4 } = ensurePattern();
  await openApp(page);
  await setParams(page, { 'post.videoOpacity': 1 });

  // Same aspect: the image fills the frame.
  const r = await appRender(page, base({ videoUrl: mp4, hashFrames: false }));
  const file = await saveAppOutput(page, null, r.bytes, 'video-layer-169.mp4');
  for (const f of [10, 45]) {
    const px = decodeFrame(file, f, W, H);
    expectNear(sample(px, W, ...imageToPixel(0.15, 0.15, W, H)), RED, 30, `red marker f${f}`);
    expectNear(sample(px, W, ...imageToPixel(0.85, 0.82, W, H)), GREEN, 30, `green marker f${f}`);
    // Away from the body the output equals the source frame.
    expectNear(sample(px, W, ...imageToPixel(0.05, 0.6, W, H)), BLUE, 24, `background f${f}`);
    // The moving bar: the source frame at this output time (the frame the pose came from).
    const barX = 64 + (200 * f) / 30 + 12;
    expectNear(sample(px, W, barX, 9, 2), WHITE, 40, `bar f${f}`);
    expectNear(sample(px, W, barX + 40, 9, 2), BLUE, 30, `after bar f${f}`);
  }

  // Portrait output: the 16:9 image is letterboxed (contain) exactly where the sim places it.
  const PW = 360;
  const PH = 640;
  const p = await appRender(page, base({ videoUrl: mp4, output: `${PW}x${PH}p30`, hashFrames: false }));
  const pfile = await saveAppOutput(page, null, p.bytes, 'video-layer-916.mp4');
  const px = decodeFrame(pfile, 10, PW, PH);
  expectNear(sample(px, PW, ...imageToPixel(0.15, 0.15, PW, PH), 2), RED, 30, 'portrait red marker');
  expectNear(sample(px, PW, ...imageToPixel(0.85, 0.82, PW, PH), 2), GREEN, 30, 'portrait green marker');
  const [, top] = imageToPixel(0.5, 0, PW, PH);
  const [, bottom] = imageToPixel(0.5, 1, PW, PH);
  expectNear(sample(px, PW, 20, top - 6, 2), BLACK, 12, 'above image');
  expectNear(sample(px, PW, 20, top + 6, 2), BLUE, 30, 'image top');
  expectNear(sample(px, PW, 20, bottom - 6, 2), BLUE, 30, 'image bottom');
  expectNear(sample(px, PW, 20, bottom + 6, 2), BLACK, 12, 'below image');
});

test('A/V offset: black before the video starts, then the offset source frame', async ({ page }) => {
  test.setTimeout(300_000);
  const { mp4 } = ensurePattern();
  await openApp(page);
  await setParams(page, { 'post.videoOpacity': 1 });
  const r = await appRender(page, base({ videoUrl: mp4, offsetMs: 1000, hashFrames: false }));
  const file = await saveAppOutput(page, null, r.bytes, 'video-layer-offset.mp4');
  const before = decodeFrame(file, 15, W, H);
  expectNear(sample(before, W, ...imageToPixel(0.05, 0.6, W, H)), BLACK, 12, 'before video start');
  // Output frame 45 = 1.5 s = source 0.5 s.
  const after = decodeFrame(file, 45, W, H);
  expectNear(sample(after, W, ...imageToPixel(0.05, 0.6, W, H)), BLUE, 24, 'after video start');
  expectNear(sample(after, W, 64 + 100 + 12, 9, 2), WHITE, 40, 'bar at source 0.5 s');
});

test('preview: the playing <video> at the song position; black before the offset start', async ({ page }) => {
  test.setTimeout(180_000);
  const { mp4 } = ensurePattern();
  const fx = ensureSyncFixtures();
  await openApp(page);
  await page.evaluate(async ([song, video]) => {
    const pp = (window as unknown as { __pp: { media: { setSong(b: Blob, n: string): void; setVideo(b: Blob, n: string): void; setOffset(ms: number): void } } }).__pp;
    pp.media.setSong(await (await fetch(song!)).blob(), 'click.wav');
    pp.media.setVideo(await (await fetch(video!)).blob(), 'pattern.mp4');
    pp.media.setOffset(500);
  }, [fx.click, mp4]);
  await setParams(page, { 'post.videoOpacity': 1 });
  await page.click('#modes button[data-mode="preview"]');
  await page.keyboard.press('h');
  await page.waitForFunction(() => (window as unknown as { __pp: { engine: { state: string } } }).__pp.engine.state === 'running', undefined, { timeout: 30_000 });
  const seek = async (t: number) => {
    await page.evaluate((x) => (window as unknown as { __pp: { media: { seek(s: number): void } } }).__pp.media.seek(x), t);
    await page.waitForTimeout(1000);
  };
  // Song 1.5 s = video 1.0 s (offset 0.5 s): the bar's left edge is at 264 px of 640.
  await seek(1.5);
  let s = await stageShot(page);
  const at = (u: number, v: number) => imageToPixel(u, v, s.w, s.h);
  expectNear(sample(s.px, s.w, ...at(0.15, 0.15)), RED, 40, 'preview red marker');
  expectNear(sample(s.px, s.w, ...at((264 + 12) / W, 9 / H), 2), WHITE, 50, 'preview bar');
  await seek(0.2);
  s = await stageShot(page);
  expectNear(sample(s.px, s.w, ...at(0.05, 0.6)), BLACK, 12, 'preview before video start');
});

test.describe('live', () => {
  let browser: Browser | null = null;
  test.beforeAll(async () => {
    const { y4m } = ensurePattern();
    browser = await chromium.launch({
      ...(existsSync('/Applications/Google Chrome.app') ? { channel: 'chrome' } : {}),
      headless: process.env.PW_HEADED !== '1',
      args: [
        '--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist',
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-video-capture=${y4m}`, '--autoplay-policy=no-user-gesture-required',
      ],
    });
  });
  test.afterAll(async () => {
    await browser?.close();
  });

  test('fake camera image shows at opacity 1; V / [ / ] change the opacity', async () => {
    test.setTimeout(180_000);
    const PORT = Number(process.env.PW_PORT ?? 5199);
    const context = await browser!.newContext({ baseURL: `http://localhost:${PORT}`, viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await openApp(page);
    await page.evaluate(() => (window as Win).__app!.setMode('live'));
    await setParams(page, { 'post.videoOpacity': 1 });
    await page.evaluate(() => (window as unknown as { __pp: { live: { start(o: object): Promise<void> } } }).__pp.live.start({ audio: 'none' }));
    await page.waitForFunction(() => document.querySelector('#stage canvas') !== null, undefined, { timeout: 60_000 });
    // Controls hidden (H) so the screenshot shows the output alone.
    await page.keyboard.press('h');
    await page.waitForTimeout(2000);
    const shot = () => stageShot(page);
    let s = await shot();
    // 1920x1080 output, 16:9 camera: the image fills the canvas.
    const at = (u: number, v: number): [number, number] => {
      const [x, y] = imageToPixel(u, v, 1920, 1080);
      return [(x / 1920) * s.w, (y / 1080) * s.h];
    };
    expectNear(sample(s.px, s.w, ...at(0.15, 0.15)), RED, 40, 'live red marker');
    expectNear(sample(s.px, s.w, ...at(0.85, 0.82)), GREEN, 40, 'live green marker');
    expectNear(sample(s.px, s.w, ...at(0.05, 0.6)), BLUE, 40, 'live background');

    const opacity = () => page.evaluate(() => (window as Win).__app!.store.preset.params['post.videoOpacity']);
    await page.keyboard.press('v');
    expect(await opacity()).toBe(0);
    await page.waitForTimeout(500);
    s = await shot();
    expectNear(sample(s.px, s.w, ...at(0.05, 0.6)), BLACK, 12, 'live opacity 0');
    await page.keyboard.press('v');
    expect(await opacity()).toBe(1);
    await page.keyboard.press('[');
    expect(await opacity()).toBeCloseTo(0.9, 6);
    await page.keyboard.press(']');
    await page.keyboard.press(']');
    expect(await opacity()).toBe(1);
    await page.evaluate(() => (window as unknown as { __pp: { live: { stop(): void } } }).__pp.live.stop());
    await context.close();
  });
});
