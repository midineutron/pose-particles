/**
 * Test hooks for tests/browser/app-*.spec.ts (also handy from the console as
 * window.__pp). Loaded by src/app/app.ts only on the dev server or in a test
 * build (VITE_TEST_HOOKS=1); never part of the production bundle.
 */
import { makeFrameClock, type PoseFrame, type PoseInputFrame, type PoseProvider, type Preset } from '../core';
import { OfflineFeatureSource } from '../audio';
import type { CameraInput, EngineTick, LiveAudioInput, LivePoseTracker, RealtimeEngine } from '../live';
import {
  OUTPUT_PRESETS,
  fileHandleTarget,
  memoryTarget,
  opfsFile,
  pcmFromChannels,
  type OutputPreset,
  type RenderTarget,
  type VideoEndMode,
} from '../offline';
import { SyntheticPose } from '../particles';
import { IdbPoseCacheStore, MediaPipePoseProvider } from '../pose';
import type { MidiClockSource } from '../time';
import type { AppMode, AppShell } from '../ui';
import type { MediaController } from './media';
import type { ProjectRenderOptions, ProjectRenderResult } from './offlineProject';

export interface TestRenderOptions {
  songUrl?: string;
  /** Synthetic song instead of songUrl: pulsing stereo tone, seconds. */
  synthSeconds?: number;
  videoUrl?: string | null;
  output: string;
  count: number;
  offsetMs?: number;
  endMode?: VideoEndMode;
  target: 'memory' | 'opfs';
  name?: string;
  hashFrames?: boolean;
  profile?: boolean;
  probeRandom?: boolean;
  /** Record per-frame pose timestamp / presence (sync checks). */
  recordFrames?: boolean;
  /** Clear the pose cache for this video first. */
  clearCache?: boolean;
  /** Deterministic synthetic poses behind the real cache + smoothing instead of MediaPipe (long-render tests). */
  syntheticPose?: boolean;
  /** Sample [frame, usedJSHeapSize, ms since start] every N frames (after gc() when exposed). */
  memoryEvery?: number;
}

export interface TestRenderResult extends Omit<ProjectRenderResult, 'hashes'> {
  hashes: string[];
  poseTs: number[];
  present: number[];
  onset: number[];
  memory: [number, number, number][];
}

export interface HookDeps {
  shell: AppShell;
  media: MediaController;
  engine: RealtimeEngine;
  camera: CameraInput;
  audioIn: LiveAudioInput;
  midi: MidiClockSource;
  tracker: LivePoseTracker;
  tickListeners: Set<(t: EngineTick) => void>;
  runRender: (o: {
    target: RenderTarget;
    output?: OutputPreset;
    count?: number;
    hashFrames?: boolean;
    profile?: boolean;
    probeRandom?: boolean;
    onFrame?: (f: number, pose: PoseFrame) => void;
    poseInner?: ProjectRenderOptions['poseInner'];
  }) => Promise<ProjectRenderResult>;
  startLive: (o?: { audio?: 'device' | 'oscillator' | 'none' }) => Promise<void>;
  stopLive: () => void;
  applyMode: (m: AppMode) => Promise<void>;
}

/** SyntheticPose indexed by source timestamp (30 fps source), standing in for MediaPipe. */
class SyntheticPoseProvider implements PoseProvider {
  private readonly gen = new SyntheticPose({ fps: 30 });
  async init(): Promise<void> {}
  async detect(_frame: PoseInputFrame, ts: number): Promise<PoseFrame> {
    return { ...this.gen.at(Math.round((ts * 30) / 1e6)), sourceTimestampUs: ts };
  }
  dispose(): void {}
}

type MemPerf = Performance & { memory?: { usedJSHeapSize: number } };

function synthSong(seconds: number, sampleRate = 48_000) {
  const n = Math.round(seconds * sampleRate);
  const l = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const beat = (i % (sampleRate / 2)) / sampleRate; // 120 BPM pulses
    l[i] = 0.3 * Math.sin((2 * Math.PI * 110 * i) / sampleRate) * Math.exp(-beat * 12) + 0.02 * Math.sin((2 * Math.PI * 3000 * i) / sampleRate);
  }
  return pcmFromChannels([l, l.slice()], sampleRate);
}

/** 16-bit PCM WAV blob from PCM (so synthetic songs go through the same decode path). */
function wavBlob(channels: readonly Float32Array[], sampleRate: number): Blob {
  const n = channels[0]!.length;
  const c = channels.length;
  const buf = new ArrayBuffer(44 + n * c * 2);
  const v = new DataView(buf);
  const s = (o: number, t: string) => [...t].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  s(0, 'RIFF');
  v.setUint32(4, 36 + n * c * 2, true);
  s(8, 'WAVE');
  s(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, c, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * c * 2, true);
  v.setUint16(32, c * 2, true);
  v.setUint16(34, 16, true);
  s(36, 'data');
  v.setUint32(40, n * c * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < c; ch++) {
      v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(channels[ch]![i]! * 32767))), true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export function createTestHooks(d: HookDeps) {
  let lastMemory: ArrayBuffer | null = null;
  let midiTimer = 0;

  async function render(t: TestRenderOptions): Promise<TestRenderResult> {
    const { media } = d;
    const song = t.songUrl ? await (await fetch(t.songUrl)).blob() : (() => {
      const p = synthSong(t.synthSeconds ?? 2);
      return wavBlob(p.channels, p.sampleRate);
    })();
    const songKey = t.songUrl ?? `synth:${t.synthSeconds ?? 2}`;
    if (media.songName !== songKey) media.setSong(song, songKey);
    const videoKey = t.videoUrl ?? '';
    if (media.videoName !== videoKey) media.setVideo(t.videoUrl ? await (await fetch(t.videoUrl)).blob() : null, videoKey);
    media.setOffset(t.offsetMs ?? 0);
    media.endMode = t.endMode ?? 'hold';
    const output = OUTPUT_PRESETS.find((p) => p.id === t.output) ?? (() => {
      const m = /^(\d+)x(\d+)p(\d+)$/.exec(t.output);
      if (!m) throw new Error(`unknown output ${t.output}`);
      return { id: t.output, width: Number(m[1]), height: Number(m[2]), fps: Number(m[3]) };
    })();
    if (t.clearCache && media.videoFile) {
      const p = await media.project();
      const store = await IdbPoseCacheStore.open();
      await store.clear(p.videoHash!, new MediaPipePoseProvider().modelId);
      store.close();
    }
    const target = t.target === 'opfs' ? await fileHandleTarget(await opfsFile(t.name ?? 'app-test.mp4')) : memoryTarget();
    const poseTs: number[] = [];
    const present: number[] = [];
    const project = await media.project();
    const feats = new OfflineFeatureSource(project.featuresAt(output.fps));
    const onset: number[] = [];
    const memory: [number, number, number][] = [];
    const gc = (globalThis as { gc?: () => void }).gc;
    const t0 = performance.now();
    const sample = (f: number) => {
      gc?.();
      const m = (performance as MemPerf).memory;
      if (m) memory.push([f, m.usedJSHeapSize, performance.now() - t0]);
    };
    const record = t.recordFrames;
    const memEvery = t.memoryEvery ?? 0;
    const r = await d.runRender({
      target,
      output,
      count: t.count,
      hashFrames: t.hashFrames,
      profile: t.profile,
      probeRandom: t.probeRandom,
      poseInner: t.syntheticPose ? { provider: new SyntheticPoseProvider(), modelId: 'synthetic-pose' } : undefined,
      onFrame: record || memEvery
        ? (f, pose) => {
            if (memEvery && f % memEvery === 0) sample(f);
            if (!record) return;
            poseTs.push(pose.sourceTimestampUs);
            present.push(pose.present ? 1 : 0);
            onset.push(feats.at(makeFrameClock(f, output.fps)).onset);
          }
        : undefined,
    });
    if (memEvery) sample(r.frames);
    const mt = target as RenderTarget & { buffer?: () => ArrayBuffer | null };
    lastMemory = mt.buffer?.() ?? null;
    return { ...r, poseTs, present, onset, memory };
  }

  async function read(name: string | null, offset: number, length: number): Promise<string> {
    const buf = name === null ? lastMemory?.slice(offset, offset + length) : await (await (await opfsFile(name)).getFile()).slice(offset, offset + length).arrayBuffer();
    if (!buf) return '';
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  /** Synthetic MIDI clock: 24 PPQN ticks with exact event timestamps, delivered in real time. */
  function injectMidiClock(bpm: number): void {
    stopMidiClock();
    const period = 60_000 / bpm / 24;
    const t0 = performance.now();
    let n = 0;
    const pump = () => {
      const now = performance.now();
      while (t0 + n * period <= now) d.midi.tracker.tick(t0 + n++ * period);
      midiTimer = window.setTimeout(pump, 4);
    };
    pump();
  }
  function stopMidiClock(): void {
    clearTimeout(midiTimer);
    midiTimer = 0;
  }

  /** Engine ticks with the song position at that tick (preview checks). */
  let recorded: { frame: number; songTime: number; onset: number; barPhase: number; beat: number; present: boolean }[] = [];
  const recorder = (t: EngineTick) =>
    recorded.push({ frame: t.frameIndex, songTime: d.media.songTime, onset: t.features.onset, barPhase: t.musical.barPhase, beat: t.musical.beat, present: t.pose.present });
  const ticks = {
    start() {
      recorded = [];
      d.tickListeners.add(recorder);
    },
    stop() {
      d.tickListeners.delete(recorder);
      return recorded;
    },
  };

  return {
    ...d,
    get tracker() {
      return d.tracker;
    },
    ticks,
    render,
    read,
    loadPreset(p: Preset) {
      d.shell.presetPanel.load(p);
    },
    live: {
      start: d.startLive,
      stop: d.stopLive,
      injectMidiClock,
      stopMidiClock,
      stats() {
        const e = d.engine;
        const s = d.midi.state();
        return {
          state: e.state,
          frameIndex: e.frameIndex,
          frames: e.frameMs.values().length,
          p50: e.frameMs.percentile(50),
          p99: e.frameMs.percentile(99),
          max: Math.max(...e.frameMs.values()),
          intervalP50: e.intervalMs.percentile(50),
          intervalP99: e.intervalMs.percentile(99),
          skippedTicks: e.skippedTicks,
          recoveries: e.recoveries,
          lastRecoveryMs: e.lastRecoveryMs,
          poseRate: d.tracker.stats.rate,
          poseDetections: d.tracker.stats.detections,
          poseMs: d.tracker.stats.inferenceMs,
          posePresent: d.tracker.pose().present,
          poseError: d.tracker.stats.error,
          poseRestarts: d.tracker.stats.restarts,
          camera: d.camera.status,
          cameraReconnects: d.camera.reconnects,
          audio: d.audioIn.mode,
          bpm: s.bpm,
          clock: s.status,
          config: e.currentConfig,
        };
      },
      resetStats: () => d.engine.resetStats(),
      simulateDeviceLost: () => d.engine.gpuDevice?.destroy(),
      simulateCameraLoss: () => d.camera.simulateLoss(),
    },
  };
}
