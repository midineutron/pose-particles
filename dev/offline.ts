/**
 * Dev page for the offline renderer (the app shell lives in src/ui).
 * - A/V offset: scrub-and-play preview of video + song, offset field + nudges.
 * - Render: fake sim (frame index + box at pose) -> H.264/AAC MP4 streamed to a picked file.
 * - window.__offline: hooks used by tests/browser/offline-*.spec.ts.
 */
import { frameToTimestampUs, type FrameSink, type PoseFrame } from '../src/core';
import {
  Mp4EncoderSink,
  OUTPUT_PRESETS,
  VideoFrameSource,
  decodeSong,
  fileHandleTarget,
  memoryTarget,
  offsetMsToUs,
  opfsFile,
  pcmFromChannels,
  pickSaveFile,
  renderOffline,
  videoFrameStats,
  type RenderProgress,
  type RenderTarget,
  type SongPcm,
  type VideoEndMode,
} from '../src/offline';
import { BrightnessPoseProvider, FakeSim, noMusicalTime, zeroFeatures } from '../src/offline/fakes';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- A/V offset preview ----------
const video = $<HTMLVideoElement>('preview');
const song = $<HTMLAudioElement>('song');
const scrub = $<HTMLInputElement>('scrub');
const offsetInput = $<HTMLInputElement>('offset');
const timeLabel = $<HTMLSpanElement>('time');
let videoFile: File | null = null;
let songFile: File | null = null;

const offsetSec = () => (Number(offsetInput.value) || 0) / 1000;

/** Put the video where the song position says it should be (video time = song time - offset). */
function syncVideo(force: boolean): void {
  const vt = song.currentTime - offsetSec();
  video.style.opacity = vt < 0 ? '0' : '1';
  const target = Math.min(Math.max(vt, 0), Number.isFinite(video.duration) ? video.duration : 0);
  if (force || Math.abs(video.currentTime - target) > 0.04) video.currentTime = target;
  if (!song.paused && vt >= 0 && video.paused) void video.play();
  if ((song.paused || vt < 0) && !video.paused) video.pause();
}

function tick(): void {
  if (Number.isFinite(song.duration)) scrub.value = String(song.currentTime / song.duration);
  timeLabel.textContent = `${song.currentTime.toFixed(3)} s`;
  syncVideo(false);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

$<HTMLInputElement>('video-file').addEventListener('change', (e) => {
  videoFile = (e.target as HTMLInputElement).files?.[0] ?? null;
  if (videoFile) video.src = URL.createObjectURL(videoFile);
});
$<HTMLInputElement>('song-file').addEventListener('change', (e) => {
  songFile = (e.target as HTMLInputElement).files?.[0] ?? null;
  if (songFile) song.src = URL.createObjectURL(songFile);
});
$<HTMLButtonElement>('play').addEventListener('click', (e) => {
  if (song.paused) void song.play();
  else song.pause();
  (e.target as HTMLButtonElement).textContent = song.paused ? 'Play' : 'Pause';
});
scrub.addEventListener('input', () => {
  if (Number.isFinite(song.duration)) song.currentTime = Number(scrub.value) * song.duration;
  syncVideo(true);
});
offsetInput.addEventListener('input', () => syncVideo(true));
document.querySelectorAll<HTMLButtonElement>('[data-nudge]').forEach((b) =>
  b.addEventListener('click', () => {
    offsetInput.value = String((Number(offsetInput.value) || 0) + Number(b.dataset.nudge));
    syncVideo(true);
  }),
);

// ---------- Render ----------
const presetSel = $<HTMLSelectElement>('preset');
for (const p of OUTPUT_PRESETS) presetSel.add(new Option(`${p.width}x${p.height} @ ${p.fps}`, p.id));
presetSel.value = '1080p60';
const outCanvas = $<HTMLCanvasElement>('out');
const progressBar = $<HTMLProgressElement>('progress');
const status = $<HTMLSpanElement>('status');
const renderBtn = $<HTMLButtonElement>('render');
const cancelBtn = $<HTMLButtonElement>('cancel');
let controller: AbortController | null = null;

function showProgress(p: RenderProgress): void {
  progressBar.value = p.framesDone / p.totalFrames;
  const eta = Number.isFinite(p.etaSec) ? `${p.etaSec.toFixed(0)} s left` : '';
  status.textContent = `${p.framesDone} / ${p.totalFrames} frames, ${p.renderFps.toFixed(1)} fps, ${eta}`;
}

renderBtn.addEventListener('click', async () => {
  if (!songFile) {
    status.textContent = 'Pick a song first (the song sets the length).';
    return;
  }
  const preset = OUTPUT_PRESETS.find((p) => p.id === presetSel.value)!;
  let handle: FileSystemFileHandle;
  try {
    handle = await pickSaveFile(`render-${preset.id}.mp4`);
  } catch {
    return; // picker dismissed
  }
  controller = new AbortController();
  renderBtn.disabled = true;
  cancelBtn.disabled = false;
  status.textContent = 'Decoding song...';
  try {
    const r = await runRender({
      pcm: await decodeSong(songFile),
      video: videoFile,
      width: preset.width,
      height: preset.height,
      fps: preset.fps,
      offsetMs: Number(offsetInput.value) || 0,
      endMode: $<HTMLSelectElement>('end-mode').value as VideoEndMode,
      target: await fileHandleTarget(handle),
      canvas: outCanvas,
      signal: controller.signal,
      onProgress: showProgress,
    });
    status.textContent = `Done: ${r.frames} frames in ${r.elapsedSec.toFixed(1)} s (${r.renderFps.toFixed(1)} fps)`;
  } catch (e) {
    status.textContent = controller.signal.aborted ? 'Cancelled; partial file removed.' : `Failed: ${String(e)}`;
  } finally {
    renderBtn.disabled = false;
    cancelBtn.disabled = true;
    controller = null;
  }
});
cancelBtn.addEventListener('click', () => controller?.abort());

// ---------- Shared render entry (UI + tests) ----------
interface RunOptions {
  pcm: SongPcm;
  video: Blob | null;
  width: number;
  height: number;
  fps: number;
  offsetMs: number;
  endMode: VideoEndMode;
  target: RenderTarget;
  canvas: HTMLCanvasElement | OffscreenCanvas;
  signal?: AbortSignal;
  onProgress?: (p: RenderProgress) => void;
  onFrame?: (f: number, pose: PoseFrame) => void;
  /** Teeth: shift every encoded timestamp by this many frames (deliberate bug). */
  tsShiftFrames?: number;
}

async function runRender(o: RunOptions) {
  const source = o.video ? await VideoFrameSource.open(o.video, o.endMode) : null;
  const sim = new FakeSim(o.canvas);
  await sim.init(null, { count: 0, width: o.width, height: o.height, seed: 1 });
  const pose = new BrightnessPoseProvider();
  const mp4 = new Mp4EncoderSink({ target: o.target, audio: o.pcm });
  const shift = o.tsShiftFrames ?? 0;
  const sink: FrameSink = shift
    ? {
        begin: (i) => mp4.begin(i),
        writeFrame: (f) => mp4.writeFrame({ ...f, timestampUs: frameToTimestampUs(f.frameIndex + shift, o.fps) }),
        end: () => mp4.end(),
        abort: (r) => mp4.abort(r),
      }
    : mp4;
  try {
    const r = await renderOffline({
      sim,
      canvas: o.canvas,
      fps: o.fps,
      audio: o.pcm,
      video: source,
      avOffsetUs: offsetMsToUs(o.offsetMs),
      pose,
      features: zeroFeatures,
      musical: noMusicalTime,
      params: {},
      sink,
      signal: o.signal,
      onProgress: o.onProgress,
      onFrame: o.onFrame,
    });
    return { ...r, codec: mp4.videoCodec, bytes: o.target.bytesWritten() };
  } finally {
    await source?.dispose();
    sim.dispose();
  }
}

// ---------- Test hooks ----------
export interface TestRenderOptions {
  videoUrl: string | null;
  songUrl?: string;
  /** Synthetic song instead of songUrl: quiet stereo sine. */
  synthSeconds?: number;
  sampleRate?: number;
  width: number;
  height: number;
  fps: number;
  offsetMs?: number;
  endMode?: VideoEndMode;
  target: 'opfs' | 'memory';
  name?: string;
  tsShiftFrames?: number;
  /** Sample performance.memory every N output frames (0 = off). */
  memoryEvery?: number;
  /** Teeth: retain this many bytes per frame (deliberate leak). */
  leakBytesPerFrame?: number;
  /** Abort after this many frames (cancel test). */
  cancelAfter?: number;
}

export interface TestRenderResult {
  frames: number;
  renderFps: number;
  elapsedSec: number;
  detectCalls: number;
  codec: string;
  bytes: number;
  framesOpen: number;
  flashFrames: number[];
  /** [frameIndex, usedJSHeapSize] samples. */
  memory: [number, number][];
  cancelled: boolean;
  error?: string;
}

function synthSong(seconds: number, sampleRate: number): SongPcm {
  const n = Math.round(seconds * sampleRate);
  const l = new Float32Array(n);
  for (let i = 0; i < n; i++) l[i] = 0.1 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
  return pcmFromChannels([l, l.slice()], sampleRate);
}

type MemPerf = Performance & { memory?: { usedJSHeapSize: number } };
const gc = (globalThis as { gc?: () => void }).gc;

async function testRender(t: TestRenderOptions): Promise<TestRenderResult> {
  const pcm = t.songUrl
    ? await decodeSong(await (await fetch(t.songUrl)).blob())
    : synthSong(t.synthSeconds ?? 2, t.sampleRate ?? 48_000);
  const videoBlob = t.videoUrl ? await (await fetch(t.videoUrl)).blob() : null;
  const name = t.name ?? 'test.mp4';
  const target = t.target === 'opfs' ? await fileHandleTarget(await opfsFile(name)) : memoryTarget();
  const flashFrames: number[] = [];
  const memory: [number, number][] = [];
  const controller = new AbortController();
  const memEvery = t.memoryEvery ?? 0;
  try {
    const r = await runRender({
      pcm,
      video: videoBlob,
      width: t.width,
      height: t.height,
      fps: t.fps,
      offsetMs: t.offsetMs ?? 0,
      endMode: t.endMode ?? 'hold',
      target,
      canvas: new OffscreenCanvas(t.width, t.height),
      signal: controller.signal,
      tsShiftFrames: t.tsShiftFrames,
      onFrame(f, pose) {
        if (t.leakBytesPerFrame) leaked.push(new Uint8Array(t.leakBytesPerFrame).fill(1));
        if (pose.present && (pose.landmarks[3] ?? 0) > 0.5) flashFrames.push(f);
        if (memEvery && f % memEvery === 0) {
          gc?.();
          const m = (performance as MemPerf).memory;
          if (m) memory.push([f, m.usedJSHeapSize]);
        }
        if (t.cancelAfter !== undefined && f + 1 >= t.cancelAfter) controller.abort();
      },
    });
    if (memEvery) {
      gc?.();
      const m = (performance as MemPerf).memory;
      if (m) memory.push([r.frames, m.usedJSHeapSize]);
    }
    return { ...r, framesOpen: videoFrameStats.open, flashFrames, memory, cancelled: false };
  } catch (e) {
    return {
      frames: 0, renderFps: 0, elapsedSec: 0, detectCalls: 0, codec: '', bytes: 0,
      framesOpen: videoFrameStats.open, flashFrames, memory, cancelled: controller.signal.aborted, error: String(e),
    };
  } finally {
    const mt = target as RenderTarget & { buffer?: () => ArrayBuffer | null };
    lastMemoryBuffer = mt.buffer?.() ?? null;
  }
}

let lastMemoryBuffer: ArrayBuffer | null = null;
const leaked: Uint8Array[] = [];

/** Base64 of [offset, offset + length) of an OPFS file (or the last memory target when name is null). */
async function readOutput(name: string | null, offset: number, length: number): Promise<string> {
  const buf = name === null ? lastMemoryBuffer : await (await (await opfsFile(name)).getFile()).slice(offset, offset + length).arrayBuffer();
  if (!buf) return '';
  const bytes = new Uint8Array(name === null ? buf.slice(offset, offset + length) : buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function outputSize(name: string): Promise<number | null> {
  const root = await navigator.storage.getDirectory();
  try {
    return (await (await root.getFileHandle(name)).getFile()).size;
  } catch {
    return null;
  }
}

async function removeOutput(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(name).catch(() => {});
}

declare global {
  interface Window {
    __offline?: {
      render: typeof testRender;
      read: typeof readOutput;
      size: typeof outputSize;
      remove: typeof removeOutput;
    };
  }
}
window.__offline = { render: testRender, read: readOutput, size: outputSize, remove: removeOutput };
