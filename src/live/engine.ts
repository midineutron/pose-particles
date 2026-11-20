/**
 * Real-time engine for live and preview: one PoseParticleSim on the stage
 * canvas, stepped by a fixed 60 Hz frame index derived from the display
 * clock. Each rAF computes the due tick; when a new tick is due the sim takes
 * exactly one fixed step (dt = 1 / fps) with the latest inputs, so a 120 Hz
 * display still steps at 60 Hz and a slow frame skips indices instead of
 * speeding the simulation up. The sim itself never reads the wall clock.
 *
 * Recovery: on WebGPU device loss (any reason except our own teardown) the
 * renderer and sim are rebuilt on a fresh canvas and the tick continues; the
 * new sim picks up the current pose on its first step.
 */
import type * as THREE from 'three/webgpu';
import {
  NO_MUSICAL_TIME,
  ZERO_FEATURES,
  emptyPose,
  makeFrameClock,
  type FeatureFrame,
  type FeatureSource,
  type MusicalTime,
  type MusicalTimeSource,
  type PoseFrame,
  type ResolvedParams,
} from '../core';
import { createRenderer } from '../particles/createRenderer';
import type { MappingInputs } from '../mapping';
import { PoseParticleSim } from '../particles';

export interface RealtimeInputs {
  /** Queried once per tick with the engine clock (live sources ignore it). */
  readonly features: FeatureSource;
  readonly musical: MusicalTimeSource;
  /** Latest (smoothed) pose; held when the source stalls. */
  pose(): PoseFrame;
}

export interface EngineConfig {
  readonly width: number;
  readonly height: number;
  readonly count: number;
  readonly seed: number;
}

export interface EngineTick {
  readonly frameIndex: number;
  readonly features: FeatureFrame;
  readonly musical: MusicalTime;
  readonly pose: PoseFrame;
}

export type EngineState = 'stopped' | 'starting' | 'running' | 'recovering' | 'error';

/** Fixed-size ring of recent samples (ms). */
export class SampleRing {
  private readonly buf: Float64Array;
  private n = 0;
  private i = 0;
  constructor(size: number) {
    this.buf = new Float64Array(size);
  }
  push(v: number): void {
    this.buf[this.i] = v;
    this.i = (this.i + 1) % this.buf.length;
    this.n = Math.min(this.n + 1, this.buf.length);
  }
  values(): number[] {
    return Array.from(this.n < this.buf.length ? this.buf.subarray(0, this.n) : this.buf);
  }
  clear(): void {
    this.n = this.i = 0;
  }
  /** Percentile (0..100) of the stored samples, NaN when empty. */
  percentile(p: number): number {
    const v = this.values().sort((a, b) => a - b);
    if (v.length === 0) return NaN;
    return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))]!;
  }
}

export interface EngineOptions {
  /** Element that holds the output canvas (replaced on recovery). */
  readonly stage: HTMLElement;
  readonly fps?: number;
  /** Resolve the working preset for one tick. */
  readonly resolve: (inputs: MappingInputs) => ResolvedParams;
  readonly onTick?: (t: EngineTick) => void;
  readonly onState?: (s: EngineState, detail?: string) => void;
  /** Frame-time samples kept for p50 / p99 (default 5 min at 60 fps). */
  readonly statsSize?: number;
}

export class RealtimeEngine {
  readonly fps: number;
  /** Tick start -> GPU work done, ms. */
  readonly frameMs: SampleRing;
  /** Interval between consecutive steps, ms. */
  readonly intervalMs: SampleRing;
  state: EngineState = 'stopped';
  frameIndex = -1;
  /** Ticks skipped because a frame took longer than one period. */
  skippedTicks = 0;
  recoveries = 0;
  /** Device loss -> first frame rendered by the rebuilt sim, ms. */
  lastRecoveryMs: number | null = null;
  canvas: HTMLCanvasElement | null = null;

  private config: EngineConfig | null = null;
  private inputs: RealtimeInputs | null = null;
  private renderer: THREE.WebGPURenderer | null = null;
  private device: GPUDevice | null = null;
  private sim: PoseParticleSim | null = null;
  private raf = 0;
  private t0 = 0;
  private lastStepAt = 0;
  private lostAt: number | null = null;
  private generation = 0;

  constructor(private readonly opts: EngineOptions) {
    this.fps = opts.fps ?? 60;
    this.frameMs = new SampleRing(opts.statsSize ?? 5 * 60 * this.fps);
    this.intervalMs = new SampleRing(opts.statsSize ?? 5 * 60 * this.fps);
  }

  get running(): boolean {
    return this.state === 'running' || this.state === 'recovering' || this.state === 'starting';
  }

  get currentConfig(): EngineConfig | null {
    return this.config;
  }

  /** The current GPU device (tests: simulate loss with device.destroy()). */
  get gpuDevice(): GPUDevice | null {
    return this.device;
  }

  setInputs(inputs: RealtimeInputs | null): void {
    this.inputs = inputs;
  }

  /** Build (or rebuild for a new config) and start ticking. */
  async start(config: EngineConfig, inputs: RealtimeInputs | null = this.inputs): Promise<void> {
    this.inputs = inputs;
    const same = this.config && this.sim && sameConfig(this.config, config);
    this.config = config;
    if (!same) {
      this.setState('starting');
      await this.build();
    }
    if (!this.raf) {
      this.t0 = performance.now() - (this.frameIndex + 1) * (1000 / this.fps);
      this.raf = requestAnimationFrame(this.loop);
    }
    this.setState('running');
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.teardown();
    this.setState('stopped');
  }

  resetStats(): void {
    this.frameMs.clear();
    this.intervalMs.clear();
    this.skippedTicks = 0;
  }

  private setState(s: EngineState, detail?: string): void {
    this.state = s;
    this.opts.onState?.(s, detail);
  }

  private teardown(): void {
    this.generation++;
    try {
      this.sim?.dispose();
    } catch {
      /* lost device */
    }
    try {
      this.renderer?.dispose();
    } catch {
      /* lost device */
    }
    this.device?.destroy();
    this.sim = null;
    this.renderer = null;
    this.device = null;
    this.canvas?.remove();
    this.canvas = null;
  }

  private async build(): Promise<void> {
    this.teardown();
    const gen = this.generation;
    const cfg = this.config!;
    const canvas = document.createElement('canvas');
    canvas.width = cfg.width;
    canvas.height = cfg.height;
    this.opts.stage.prepend(canvas);
    this.canvas = canvas;
    const renderer = await createRenderer(canvas, cfg.width, cfg.height);
    const device = (renderer.backend as unknown as { device: GPUDevice }).device;
    const sim = new PoseParticleSim();
    await sim.init({ renderer }, { count: cfg.count, width: cfg.width, height: cfg.height, seed: cfg.seed });
    if (gen !== this.generation) {
      sim.dispose();
      renderer.dispose();
      device.destroy();
      return;
    }
    this.renderer = renderer;
    this.device = device;
    this.sim = sim;
    void device.lost.then((info) => {
      if (gen === this.generation) void this.recover(info.message || info.reason || 'unknown');
    });
  }

  private async recover(reason: string): Promise<void> {
    this.lostAt = performance.now();
    this.recoveries++;
    this.sim = null;
    this.setState('recovering', reason);
    try {
      await this.build();
      if (this.raf) this.setState('running');
    } catch (e) {
      this.setState('error', String(e));
    }
  }

  private readonly loop = (now: number): void => {
    this.raf = requestAnimationFrame(this.loop);
    const sim = this.sim;
    const inputs = this.inputs;
    const device = this.device;
    if (!sim || !device) return;
    const due = Math.floor(((now - this.t0) * this.fps) / 1000);
    if (due <= this.frameIndex) return;
    if (this.frameIndex >= 0 && due > this.frameIndex + 1) this.skippedTicks += due - this.frameIndex - 1;
    const start = performance.now();
    if (this.lastStepAt) this.intervalMs.push(start - this.lastStepAt);
    this.lastStepAt = start;
    this.frameIndex = due;

    const clock = makeFrameClock(due, this.fps);
    const features = inputs ? inputs.features.at(clock) : ZERO;
    const musical = inputs ? inputs.musical.at(clock) : NONE;
    const pose = inputs ? inputs.pose() : EMPTY;
    const params = this.opts.resolve({ features, musical });
    try {
      sim.step({ clock, features, musical, pose, params });
      sim.render();
    } catch (e) {
      // A lost device can throw here before device.lost resolves; recovery follows.
      console.warn('engine: frame failed', e);
      return;
    }
    const gen = this.generation;
    void device.queue.onSubmittedWorkDone().then(
      () => {
        if (gen !== this.generation) return;
        this.frameMs.push(performance.now() - start);
        if (this.lostAt !== null) {
          this.lastRecoveryMs = performance.now() - this.lostAt;
          this.lostAt = null;
        }
      },
      () => {},
    );
    this.opts.onTick?.({ frameIndex: due, features, musical, pose });
  };
}

const ZERO = ZERO_FEATURES;
const NONE = NO_MUSICAL_TIME;
const EMPTY = emptyPose();

function sameConfig(a: EngineConfig, b: EngineConfig): boolean {
  return a.width === b.width && a.height === b.height && a.count === b.count && a.seed === b.seed;
}
