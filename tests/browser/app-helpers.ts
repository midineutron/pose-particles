/** Node-side helpers for the end-to-end app tests (tests/browser/app-*.spec.ts). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { TestRenderOptions, TestRenderResult } from '../../src/app/testHooks';

/** Outside test-results/, which Playwright clears at run start (outputs could vanish mid-test). */
export const APP_OUT_DIR = 'fixtures-out/app-out';
const PERSON_IMAGE_URL = 'https://storage.googleapis.com/mediapipe-assets/pose.jpg';
const PERSON_DIR = 'fixtures-out/person';

/**
 * A clip with a real person in it: the public MediaPipe sample photo panned
 * left and right on a 16:9 black canvas (default 960x540). Returns null when the image
 * cannot be downloaded (tests then skip).
 */
export async function ensurePersonVideo(seconds: number, fps = 30, height = 540): Promise<string | null> {
  mkdirSync(PERSON_DIR, { recursive: true });
  const img = join(PERSON_DIR, 'pose.jpg');
  if (!existsSync(img)) {
    try {
      const r = await fetch(PERSON_IMAGE_URL);
      if (!r.ok) return null;
      writeFileSync(img, Buffer.from(await r.arrayBuffer()));
    } catch {
      return null;
    }
  }
  const width = Math.round((height * 16) / 9);
  const imgW = Math.round((height * 1000) / 667 / 2) * 2;
  const file = join(PERSON_DIR, `person-${seconds}s-${fps}fps${height === 540 ? '' : `-${height}p`}.mp4`);
  if (!existsSync(file)) {
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-loop', '1', '-i', img,
      '-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=${fps}:d=${seconds}`,
      '-filter_complex', `[0:v]scale=${imgW}:${height}[p];[1:v][p]overlay=x='${(width - imgW) / 2}+${height / 9}*sin(2*PI*t/2)':y=0:shortest=1,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-r', String(fps), '-t', String(seconds), file,
    ]);
  }
  return `/${file}`;
}

/** Same clip as a Y4M file for Chrome's fake camera (--use-file-for-fake-video-capture). */
export async function ensurePersonY4m(seconds = 4): Promise<string | null> {
  const mp4 = await ensurePersonVideo(seconds);
  if (!mp4) return null;
  const file = join(PERSON_DIR, `person-${seconds}s.y4m`);
  if (!existsSync(file)) {
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp4.slice(1), '-pix_fmt', 'yuv420p', file]);
  }
  return join(process.cwd(), file);
}

export async function openApp(page: Page, logs: string[] = []): Promise<void> {
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto('/');
  await page.waitForFunction(() => (window as { __pp?: unknown }).__pp !== undefined, undefined, { timeout: 30_000 });
}

type PP = { render(o: TestRenderOptions): Promise<TestRenderResult>; read(n: string | null, o: number, l: number): Promise<string> };

export async function appRender(page: Page, opts: TestRenderOptions): Promise<TestRenderResult> {
  return page.evaluate((o) => (window as unknown as { __pp: PP }).__pp.render(o), opts);
}

/** Copy the last render output (memory target, or OPFS by name) to disk. */
export async function saveAppOutput(page: Page, name: string | null, bytes: number, file: string): Promise<string> {
  mkdirSync(APP_OUT_DIR, { recursive: true });
  const parts: Buffer[] = [];
  const step = 4 * 2 ** 20;
  for (let off = 0; off < bytes; off += step) {
    const b64 = await page.evaluate(([n, o, l]) => (window as unknown as { __pp: PP }).__pp.read(n, o, l), [name, off, step] as const);
    parts.push(Buffer.from(b64, 'base64'));
  }
  const path = join(APP_OUT_DIR, file);
  writeFileSync(path, Buffer.concat(parts));
  return path;
}

export function pct(values: number[], p: number): number {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))]!;
}
