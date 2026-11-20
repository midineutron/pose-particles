import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TASKS_VISION_VERSION, hashVideo, packLandmarks, rankPoses } from '../../src/pose';

/** Copy of `b` with bit 0 of byte `i` flipped. */
function flip(b: Uint8Array<ArrayBuffer>, i: number): Uint8Array<ArrayBuffer> {
  const c = b.slice();
  c[i] = c[i]! ^ 1;
  return c;
}

function bytes(n: number, seed: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    b[i] = s >>> 24;
  }
  return b;
}

const EDGE = 1024;

describe('video hash', () => {
  it('is stable for identical content', async () => {
    const b = bytes(10_000, 1);
    expect(await hashVideo(new Blob([b]), EDGE)).toBe(await hashVideo(new Blob([b.slice()]), EDGE));
  });

  it('is a known value (format is part of the cache key; changing it orphans caches)', async () => {
    expect(await hashVideo(new Blob([new Uint8Array([1, 2, 3])]), EDGE)).toBe(
      'v1-' + (await expectedSmall()),
    );
  });

  it('changes with the head, the tail or the size', async () => {
    const b = bytes(10_000, 1);
    const base = await hashVideo(new Blob([b]), EDGE);
    const head = flip(b, 10);
    const tail = flip(b, 9_990);
    expect(await hashVideo(new Blob([head]), EDGE)).not.toBe(base);
    expect(await hashVideo(new Blob([tail]), EDGE)).not.toBe(base);
    expect(await hashVideo(new Blob([b.slice(0, 9_999)]), EDGE)).not.toBe(base);
  });

  it('only reads the edges: a change in the middle does not change the hash', async () => {
    const b = bytes(10_000, 1);
    const mid = flip(b, 5_000);
    expect(await hashVideo(new Blob([mid]), EDGE)).toBe(await hashVideo(new Blob([b]), EDGE));
  });

  it('hashes small files whole', async () => {
    const b = bytes(1_500, 2);
    const mid = flip(b, 750);
    expect(await hashVideo(new Blob([mid]), EDGE)).not.toBe(await hashVideo(new Blob([b]), EDGE));
  });
});

async function expectedSmall(): Promise<string> {
  // size 3 as u64 LE followed by the bytes, hashed with SHA-256.
  const buf = new Uint8Array([3, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('');
}

describe('pose selection', () => {
  const pose = (vis: number) => Array.from({ length: 33 }, (_, i) => ({ x: i / 33, y: vis, z: 0, visibility: vis }));

  it('keeps the most confident person', () => {
    const poses = [pose(0.3), pose(0.9), pose(0.6)];
    expect(rankPoses(poses, 1)).toEqual([1]);
    const lm = packLandmarks(rankPoses(poses, 1).map((i) => poses[i]!));
    expect(lm.length).toBe(33 * 4);
    expect(lm[3]).toBeCloseTo(0.9);
  });

  it('returns nothing when nobody is detected', () => {
    expect(rankPoses([], 1)).toEqual([]);
  });
});

describe('config', () => {
  it('CDN wasm version matches the installed @mediapipe/tasks-vision', () => {
    const pkg = JSON.parse(readFileSync('node_modules/@mediapipe/tasks-vision/package.json', 'utf8')) as { version: string };
    expect(TASKS_VISION_VERSION).toBe(pkg.version);
  });
});
