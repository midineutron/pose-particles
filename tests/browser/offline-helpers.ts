/** Node-side helpers for the offline render browser tests (fixtures, page hooks, ffprobe). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { TestRenderOptions, TestRenderResult } from '../../dev/offline';

// Not under test-results/: Playwright cleans that directory asynchronously at run start.
export const OUT_DIR = 'fixtures-out/offline-out';

/** Sync fixtures: flash at 5.000 s + click at 5.000 s (WAV and AAC .m4a), and a click at 5.200 s for the offset test. */
export function ensureSyncFixtures(): { video: string; click: string; clickM4a: string; clickShifted: string } {
  const gen = (out: string, at: string) => {
    if (!existsSync(join(out, 'sync-click-48000.m4a'))) {
      execFileSync('node', ['scripts/fixtures/sync-fixture.mjs', '--out', out, '--fps', '30', '--at', at], { stdio: 'inherit' });
    }
  };
  gen('fixtures-out/offline-sync', '5');
  gen('fixtures-out/offline-shift', '5.2');
  return {
    video: '/fixtures-out/offline-sync/sync-flash-30fps.mp4',
    click: '/fixtures-out/offline-sync/sync-click-48000.wav',
    clickM4a: '/fixtures-out/offline-sync/sync-click-48000.m4a',
    clickShifted: '/fixtures-out/offline-shift/sync-click-48000.wav',
  };
}

/** Low-cost long source: 320x180 test pattern (30 fps unless given). */
export function ensureLongVideo(seconds: number, fps = 30): string {
  const dir = 'fixtures-out/offline-long';
  const file = join(dir, `long-${seconds}s${fps === 30 ? '' : `-${fps}fps`}.mp4`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=${fps}:d=${seconds}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '60', file,
    ]);
  }
  return `/${file}`;
}

export async function openPage(page: Page, logs: string[] = []): Promise<void> {
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto('/dev/offline.html');
  await page.waitForFunction(() => window.__offline !== undefined);
}

export async function render(page: Page, opts: TestRenderOptions): Promise<TestRenderResult> {
  return page.evaluate((o) => window.__offline!.render(o), opts);
}

/** Copy an OPFS output file (or the last memory target when name is null) to disk. */
export async function saveOutput(page: Page, name: string | null, bytes: number, file: string): Promise<string> {
  mkdirSync(OUT_DIR, { recursive: true });
  const parts: Buffer[] = [];
  const step = 4 * 2 ** 20;
  for (let off = 0; off < bytes; off += step) {
    const b64 = await page.evaluate(([n, o, l]) => window.__offline!.read(n, o, l), [name, off, step] as const);
    parts.push(Buffer.from(b64, 'base64'));
  }
  const path = join(OUT_DIR, file);
  writeFileSync(path, Buffer.concat(parts));
  return path;
}

export interface ProbeStream {
  codec_type: string;
  codec_name: string;
  profile?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  nb_frames?: string;
  duration?: string;
  start_time?: string;
  sample_rate?: string;
  avg_frame_rate?: string;
}

export function ffprobe(path: string): ProbeStream[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path], { encoding: 'utf8' });
  return (JSON.parse(out) as { streams: ProbeStream[] }).streams;
}

/** Output frame indices (from pts) of decoded frames whose mean luma > 200. */
export function whiteFrames(path: string, fps: number): number[] {
  const pts = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', path], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map(Number);
  const raw = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-an', '-fps_mode', 'passthrough', '-vf', 'scale=16:9,format=gray', '-f', 'rawvideo', 'pipe:'],
    { maxBuffer: 1 << 30 },
  );
  const size = 16 * 9;
  if (raw.length / size !== pts.length) throw new Error(`decoded ${raw.length / size} frames but ffprobe listed ${pts.length}`);
  const hits: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    let s = 0;
    for (let j = 0; j < size; j++) s += raw[i * size + j]!;
    if (s / size > 200) hits.push(Math.round(pts[i]! * fps));
  }
  return hits;
}

/** First decoded audio sample (mono mix, native rate) with |x| > threshold, or -1. */
export function firstLoudSample(path: string, sampleRate: number, threshold = 0.3): number {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:'], {
    maxBuffer: 1 << 30,
  });
  const f = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  return f.findIndex((x) => Math.abs(x) > threshold);
}
