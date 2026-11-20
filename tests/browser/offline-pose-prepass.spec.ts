import { expect, test, type Page } from '@playwright/test';
import { ensureLongVideo, ensureSyncFixtures } from './offline-helpers';

/**
 * Pose cache vs render history (review MAJOR 1) and output release on failure
 * (MAJOR 4), through the real renderProject (src/app/offlineProject.ts): real
 * sim, WebCodecs + MP4. Pose comes from a tracker-like fake whose detections
 * depend on every frame it saw since init(), like MediaPipe VIDEO mode, so any
 * frame detected out of sequence shows up in the poses and the frame hashes.
 * Hashes are SHA-256 of the captured VideoFrames handed to the encoder.
 */

interface RunOptions {
  videoUrl: string | null;
  /** Garbage bytes as the video (unsupported container/codec). */
  badVideo?: boolean;
  seconds: number;
  width: number;
  height: number;
  fps: number;
  /** In-page MemoryPoseCacheStore by name (persists across calls on the page). */
  store: string;
  /** Abort after this many rendered output frames. */
  cancelAtFrame?: number;
  /** Abort after this many pre-pass source frames. */
  cancelAtPoseFrame?: number;
  hashFrames?: boolean;
  /** OPFS file name; memory target when omitted. */
  opfs?: string;
}

interface RunResult {
  error: string | null;
  frames: number;
  hashes: string[];
  /** Per output frame: nose x of the smoothed pose that reached the sim (-1 = no person). */
  poses: number[];
  inferenceCalls: number;
  cacheHits: number;
  prepass: { ran: boolean; frames: number } | null;
  poseProgress: [number, number][];
  renderProgressBeforePose: boolean;
  aacPriming: { measured: number; applied: number } | null;
  discards: number;
}

declare global {
  interface Window {
    __prepass?: { run(o: RunOptions): Promise<RunResult> };
  }
}

async function install(page: Page): Promise<void> {
  await page.goto('/dev/offline.html');
  await page.evaluate(async () => {
    const [{ OfflineProject, renderProject }, { createAppRegistry }, { BUILTIN_PRESETS }, pose, offline, core] = await Promise.all([
      import('/src/app/offlineProject.ts' as string),
      import('/src/app/registry.ts' as string),
      import('/src/mapping/index.ts' as string),
      import('/src/pose/index.ts' as string),
      import('/src/offline/index.ts' as string),
      import('/src/core/index.ts' as string),
    ]);
    const stores = new Map<string, unknown>();
    const registry = createAppRegistry();

    /** Tracker-like fake: output depends on how many frames it has seen since init(). */
    class TrackerFake {
      seen = 0;
      async init() {
        this.seen = 0;
      }
      async detect(frame: VideoFrame, ts: number) {
        const lm = new Float32Array(core.PERSON_STRIDE);
        const n = this.seen++;
        for (let i = 0; i < lm.length; i += 4) {
          lm[i] = 0.3 + 0.4 * ((n * 0.037 + i * 0.001) % 1);
          lm[i + 1] = 0.2 + 0.6 * ((n * 0.023 + i * 0.002) % 1);
          lm[i + 3] = 1;
        }
        return { present: true, personCount: 1, landmarks: lm, mask: null, sourceTimestampUs: ts, sourceWidth: frame.displayWidth, sourceHeight: frame.displayHeight };
      }
      dispose() {}
    }

    async function run(o: RunOptions): Promise<RunResult> {
      const n = Math.round(o.seconds * 48_000);
      const l = new Float32Array(n);
      for (let i = 0; i < n; i++) l[i] = 0.2 * Math.sin((2 * Math.PI * 110 * i) / 48_000) * (1 + Math.sin(i / 4000));
      const song = offline.pcmFromChannels([l, l.slice()], 48_000);
      const video = o.badVideo
        ? new Blob([new Uint8Array(4096).fill(7)], { type: 'video/mp4' })
        : o.videoUrl
          ? await (await fetch(o.videoUrl)).blob()
          : null;
      const project = new OfflineProject(song, video, o.videoUrl ?? 'bad');
      if (!stores.has(o.store)) stores.set(o.store, new pose.MemoryPoseCacheStore());
      const base = o.opfs ? await offline.fileHandleTarget(await offline.opfsFile(o.opfs)) : offline.memoryTarget();
      let discards = 0;
      const target = { ...base, target: base.target, bytesWritten: base.bytesWritten, discard: () => (discards++, base.discard()) };
      const ctl = new AbortController();
      const poses: number[] = [];
      const poseProgress: [number, number][] = [];
      let rendered = false;
      let renderProgressBeforePose = false;
      try {
        const r = await renderProject({
          project,
          preset: BUILTIN_PRESETS[0],
          registry,
          musical: { bpm: 120, downbeatOffsetMs: 0, beatsPerBar: 4 },
          output: { id: 'test', width: o.width, height: o.height, fps: o.fps },
          count: 20_000,
          endMode: 'hold',
          offsetMs: 0,
          target,
          poseStore: stores.get(o.store),
          poseInner: { provider: new TrackerFake(), modelId: 'tracker-fake' },
          signal: ctl.signal,
          hashFrames: o.hashFrames,
          onPoseProgress(p: { framesDone: number; totalFrames: number }) {
            if (rendered) renderProgressBeforePose = true;
            poseProgress.push([p.framesDone, p.totalFrames]);
            if (o.cancelAtPoseFrame !== undefined && p.framesDone >= o.cancelAtPoseFrame) ctl.abort();
          },
          onProgress() {
            rendered = true;
          },
          onFrame(f: number, p: { present: boolean; landmarks: Float32Array }) {
            poses.push(p.present ? p.landmarks[0]! : -1);
            if (o.cancelAtFrame !== undefined && f + 1 >= o.cancelAtFrame) ctl.abort();
          },
        });
        return {
          error: null, frames: r.frames, hashes: r.hashes, poses, inferenceCalls: r.inferenceCalls, cacheHits: r.cacheHits,
          prepass: r.posePrepass, poseProgress, renderProgressBeforePose, aacPriming: r.aacPriming, discards,
        };
      } catch (e) {
        return {
          error: String(e), frames: 0, hashes: [], poses, inferenceCalls: 0, cacheHits: 0,
          prepass: null, poseProgress, renderProgressBeforePose, aacPriming: null, discards,
        };
      }
    }
    window.__prepass = { run };
  });
}

const run = (page: Page, o: RunOptions) => page.evaluate((x) => window.__prepass!.run(x), o);

test.describe.configure({ timeout: 300_000 });

test('cancel at 50% then re-render = cold render (identical frame hashes)', async ({ page }) => {
  const { video } = ensureSyncFixtures(); // 30 fps source
  await install(page);
  const base = { videoUrl: video, seconds: 2, width: 320, height: 180, fps: 30, hashFrames: true };

  const cold = await run(page, { ...base, store: 'cold' });
  expect(cold.error).toBeNull();
  expect(cold.frames).toBe(60);
  expect(cold.hashes).toHaveLength(60);
  expect(new Set(cold.hashes).size).toBeGreaterThan(50);
  expect(cold.prepass).toEqual({ ran: true, frames: 60, elapsedSec: expect.any(Number) });
  expect(cold.cacheHits).toBe(60);
  // Pre-pass progress is reported per source frame, all of it before the render starts.
  expect(cold.poseProgress.at(-1)).toEqual([60, 60]);
  expect(cold.renderProgressBeforePose).toBe(false);
  // AAC priming is reported, and sane.
  expect(cold.aacPriming!.applied).toBe(cold.aacPriming!.measured);
  expect(cold.aacPriming!.applied).toBeGreaterThanOrEqual(0);
  expect(cold.aacPriming!.applied).toBeLessThanOrEqual(4096);

  // Cancel during the render at 50%, then render again on the same cache.
  const cancelled = await run(page, { ...base, store: 'warm', cancelAtFrame: 30 });
  expect(cancelled.error).toMatch(/abort/i);
  const again = await run(page, { ...base, store: 'warm' });
  expect(again.poses).toEqual(cold.poses);
  expect(again.hashes).toEqual(cold.hashes);
  expect(again.inferenceCalls).toBe(0); // the pre-pass had finished before the cancel

  // Cancel during the pose pre-pass at 50%: the next render restarts it from frame 0.
  const cancelledPose = await run(page, { ...base, store: 'warm2', cancelAtPoseFrame: 30 });
  expect(cancelledPose.error).toMatch(/abort/i);
  const again2 = await run(page, { ...base, store: 'warm2' });
  expect(again2.prepass).toEqual({ ran: true, frames: 60, elapsedSec: expect.any(Number) });
  expect(again2.hashes).toEqual(cold.hashes);
});

test('a 30 fps render then a 60 fps render gives the poses of a cold 60 fps render', async ({ page }) => {
  const video = ensureLongVideo(2, 60); // 60 fps source: a 30 fps output only visits every other frame
  await install(page);
  const base = { videoUrl: video, seconds: 2, width: 320, height: 180 };
  const r30 = await run(page, { ...base, fps: 30, store: 'mixed' });
  expect(r30.error).toBeNull();
  const r60 = await run(page, { ...base, fps: 60, store: 'mixed' });
  const cold60 = await run(page, { ...base, fps: 60, store: 'cold60' });
  expect(r60.error).toBeNull();
  expect(cold60.poses).toHaveLength(120);
  expect(new Set(cold60.poses).size).toBeGreaterThan(100);
  expect(r60.poses).toEqual(cold60.poses);
});

test('a render that fails before the sink begins discards the output (unsupported video)', async ({ page }) => {
  await install(page);
  const r = await run(page, { videoUrl: null, badVideo: true, seconds: 1, width: 320, height: 180, fps: 30, store: 'x', opfs: 'bad-video.mp4' });
  expect(r.error).not.toBeNull();
  expect(r.discards).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate((n) => window.__offline!.size(n), 'bad-video.mp4')).toBeNull();
});
