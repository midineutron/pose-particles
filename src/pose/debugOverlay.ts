/**
 * Debug overlay page logic (dev/pose.html, Phase 1): load a local video, run
 * pose detection frame by frame (seek + detect, through the IndexedDB cache)
 * or in real time, and draw the skeleton + mask over the video.
 */
import { LANDMARK_STRIDE, POSE_BONES, POSE_LANDMARK_COUNT, type PoseFrame, type PoseProvider } from '../core';
import { CachedPoseProvider, IdbPoseCacheStore } from './cache';
import { MediaPipePoseProvider } from './mediapipeProvider';
import { DEFAULT_POSE_SMOOTHING, PoseSmoother, type PoseSmoothingParams } from './oneEuro';
import { hashVideo } from './videoHash';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const overlay = $<HTMLCanvasElement>('overlay');
const ctx = overlay.getContext('2d')!;
const status = $<HTMLDivElement>('status');
const num = (id: string) => Number($<HTMLInputElement>(id).value);
const checked = (id: string) => $<HTMLInputElement>(id).checked;

$<HTMLInputElement>('minCutoff').value = String(DEFAULT_POSE_SMOOTHING.minCutoff);
$<HTMLInputElement>('beta').value = String(DEFAULT_POSE_SMOOTHING.beta);

let file: File | undefined;
let videoHash = '';
let store: IdbPoseCacheStore | undefined;
let mp: MediaPipePoseProvider | undefined;
let provider: PoseProvider | undefined;
let cached: CachedPoseProvider | undefined;
let smoother = new PoseSmoother();
let frameIndex = 0;
let running = false;
const timings: number[] = [];

function smoothingParams(): PoseSmoothingParams {
  return { ...DEFAULT_POSE_SMOOTHING, enabled: checked('smooth') ? 1 : 0, minCutoff: num('minCutoff'), beta: num('beta') };
}

function resetSmoother(): void {
  smoother = new PoseSmoother(smoothingParams(), num('fps'));
}

async function ensureProvider(): Promise<void> {
  const delegate = $<HTMLSelectElement>('delegate').value as 'GPU' | 'CPU';
  const useCache = checked('useCache');
  if (provider && mp?.config.delegate === delegate && (cached !== undefined) === useCache) return;
  provider?.dispose();
  mp = new MediaPipePoseProvider({ delegate });
  store ??= await IdbPoseCacheStore.open();
  cached = useCache ? new CachedPoseProvider(mp, store, videoHash, mp.modelId) : undefined;
  provider = cached ?? mp;
  setStatus('loading model...');
  await provider.init({ maxPeople: 1, segmentation: true });
}

function setStatus(extra = ''): void {
  const sorted = [...timings].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const c = cached?.counters;
  status.textContent =
    `frame ${frameIndex}  t=${video.currentTime.toFixed(3)}s  ` +
    `inference median ${med.toFixed(1)} ms (n=${timings.length}, last ${(mp?.lastInferenceMs ?? 0).toFixed(1)} ms)  ` +
    (c ? `cache hits ${c.hits} misses ${c.misses} inferences ${c.inferenceCalls}  ` : 'cache off  ') +
    extra;
}

function draw(pose: PoseFrame): void {
  const w = (overlay.width = video.videoWidth);
  const h = (overlay.height = video.videoHeight);
  ctx.clearRect(0, 0, w, h);
  if (pose.mask && checked('showMask')) {
    const m = pose.mask;
    const img = new ImageData(m.width, m.height);
    for (let i = 0; i < m.data.length; i++) {
      img.data[i * 4] = 0;
      img.data[i * 4 + 1] = 200;
      img.data[i * 4 + 2] = 255;
      img.data[i * 4 + 3] = m.data[i]! * 0.5;
    }
    const tmp = new OffscreenCanvas(m.width, m.height);
    tmp.getContext('2d')!.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tmp, 0, 0, w, h);
  }
  if (!pose.present) return;
  const lm = pose.landmarks;
  const vis = (i: number) => lm[i * LANDMARK_STRIDE + 3]!;
  const pt = (i: number) => [lm[i * LANDMARK_STRIDE]! * w, lm[i * LANDMARK_STRIDE + 1]! * h] as const;
  ctx.lineWidth = Math.max(2, w / 400);
  for (const [a, b] of POSE_BONES) {
    ctx.strokeStyle = `rgba(255,220,0,${Math.min(vis(a), vis(b)).toFixed(2)})`;
    ctx.beginPath();
    ctx.moveTo(...pt(a));
    ctx.lineTo(...pt(b));
    ctx.stroke();
  }
  for (let i = 0; i < POSE_LANDMARK_COUNT; i++) {
    ctx.fillStyle = vis(i) >= 0.5 ? '#ff3b6b' : '#666';
    const [x, y] = pt(i);
    ctx.beginPath();
    ctx.arc(x, y, ctx.lineWidth * 1.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

async function detectCurrent(timestampUs: number): Promise<void> {
  const bitmap = await createImageBitmap(video);
  try {
    const before = cached?.counters.inferenceCalls;
    const raw = await provider!.detect(bitmap, timestampUs);
    if (cached === undefined || cached.counters.inferenceCalls !== before) timings.push(mp!.lastInferenceMs);
    smoother.setParams(smoothingParams());
    draw(smoother.apply(raw));
  } finally {
    bitmap.close();
  }
}

function seek(t: number): Promise<void> {
  return new Promise((resolve) => {
    video.addEventListener('seeked', () => resolve(), { once: true });
    video.currentTime = t;
  });
}

/** Offline-style: seek to frame f's timestamp, detect, draw. Frame-derived timestamps, never wall clock. */
async function stepFrame(): Promise<boolean> {
  const fps = num('fps');
  const t = frameIndex / fps;
  if (t >= video.duration) return false;
  await seek(t);
  await detectCurrent(Math.round((frameIndex * 1e6) / fps));
  frameIndex++;
  setStatus();
  return true;
}

async function runFrames(): Promise<void> {
  await ensureProvider();
  running = true;
  while (running && (await stepFrame())) {
    /* keep stepping */
  }
  running = false;
}

/** Live-style: play in real time, detect the presented frame whenever the worker is idle. */
async function runLive(): Promise<void> {
  await ensureProvider();
  resetSmoother();
  running = true;
  const onFrame = (_now: number, meta: VideoFrameCallbackMetadata) => {
    if (!running) return;
    if (!mp!.busy) {
      void detectCurrent(Math.round(meta.mediaTime * 1e6)).then(() => setStatus());
    }
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
  await video.play();
}

$<HTMLInputElement>('file').addEventListener('change', async (e) => {
  file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  running = false;
  provider?.dispose();
  provider = undefined;
  video.src = URL.createObjectURL(file);
  await new Promise((r) => video.addEventListener('loadeddata', r, { once: true }));
  videoHash = await hashVideo(file);
  frameIndex = 0;
  timings.length = 0;
  resetSmoother();
  setStatus(`hash ${videoHash.slice(0, 12)}...`);
});

const guard = (fn: () => Promise<unknown>) => () => {
  if (!file) return;
  fn().catch((err) => setStatus(`error: ${err instanceof Error ? err.message : String(err)}`));
};

$('step').addEventListener('click', guard(async () => {
  await ensureProvider();
  await stepFrame();
}));
$('run').addEventListener('click', guard(runFrames));
$('live').addEventListener('click', guard(runLive));
$('stop').addEventListener('click', () => {
  running = false;
  video.pause();
});
$('clearCache').addEventListener('click', guard(async () => {
  store ??= await IdbPoseCacheStore.open();
  const m = new MediaPipePoseProvider({ delegate: $<HTMLSelectElement>('delegate').value as 'GPU' | 'CPU' });
  await store.clear(videoHash, m.modelId);
  frameIndex = 0;
  resetSmoother();
  setStatus('cache cleared');
}));
for (const id of ['smooth', 'minCutoff', 'beta', 'fps']) $(id).addEventListener('change', resetSmoother);
