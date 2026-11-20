/**
 * Test / dev stand-ins for modules built elsewhere (not exported from index).
 * - FakeSim: Canvas2D "sim" that draws the frame index and a box at the pose
 *   nose position; fills white when the pose reports a flash.
 * - BrightnessPoseProvider: "detects" a person whose nose visibility is the
 *   mean luma of the frame, so a white source frame becomes a flash.
 */
import {
  LANDMARK_STRIDE,
  NO_MUSICAL_TIME,
  PERSON_STRIDE,
  PoseLandmark,
  ZERO_FEATURES,
  type FeatureSource,
  type FramePixels,
  type MusicalTimeSource,
  type ParticleSim,
  type PoseFrame,
  type PoseInputFrame,
  type PoseProvider,
  type RenderContext,
  type SimConfig,
  type SimInput,
} from '../core';

export class FakeSim implements ParticleSim {
  private ctx2d: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  private input: SimInput | null = null;
  private config: SimConfig | null = null;

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const c = canvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!c) throw new Error('2d context unavailable');
    this.ctx2d = c;
  }

  async init(_ctx: RenderContext | null, config: SimConfig): Promise<void> {
    this.config = config;
    this.resize(config.width, config.height);
  }

  step(input: SimInput): void {
    this.input = input;
  }

  render(): void {
    const { input, ctx2d: g } = this;
    const { width: w, height: h } = this.canvas;
    if (!input) return;
    const p = input.pose;
    const nose = PoseLandmark.nose * LANDMARK_STRIDE;
    const flash = p.present && (p.landmarks[nose + 3] ?? 0) > 0.5;
    g.fillStyle = flash ? '#fff' : '#000';
    g.fillRect(0, 0, w, h);
    if (p.present && !flash) {
      const s = Math.round(h / 10);
      g.fillStyle = '#0f0';
      g.fillRect((p.landmarks[nose] ?? 0) * w - s / 2, (p.landmarks[nose + 1] ?? 0) * h - s / 2, s, s);
    }
    g.fillStyle = flash ? '#000' : '#888';
    g.font = `${Math.round(h / 8)}px monospace`;
    g.fillText(String(input.clock.frameIndex), w * 0.05, h * 0.2);
  }

  resize(width: number, height: number): void {
    this.canvas.width = width;
    this.canvas.height = height;
  }

  async readPixels(): Promise<FramePixels> {
    const { width, height } = this.canvas;
    const d = this.ctx2d.getImageData(0, 0, width, height).data;
    return { width, height, data: new Uint8Array(d.buffer, d.byteOffset, d.byteLength) };
  }

  dispose(): void {
    this.input = null;
    this.config = null;
  }
}

export class BrightnessPoseProvider implements PoseProvider {
  detectCalls = 0;
  private probe = new OffscreenCanvas(16, 16);
  private g = this.probe.getContext('2d', { willReadFrequently: true })!;
  private lastTs = Number.NEGATIVE_INFINITY;

  async init(): Promise<void> {}

  async detect(frame: PoseInputFrame, timestampUs: number): Promise<PoseFrame> {
    if (!(timestampUs > this.lastTs)) throw new Error(`detect timestamps must increase: ${timestampUs} <= ${this.lastTs}`);
    this.lastTs = timestampUs;
    this.detectCalls++;
    this.g.drawImage(frame, 0, 0, 16, 16);
    const d = this.g.getImageData(0, 0, 16, 16).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += d[i]! + d[i + 1]! + d[i + 2]!;
    const luma = sum / (3 * 255 * 256);
    const landmarks = new Float32Array(PERSON_STRIDE);
    const nose = PoseLandmark.nose * LANDMARK_STRIDE;
    // Box drifts with the source timestamp so held/looped frames are visible.
    landmarks[nose] = 0.2 + 0.6 * ((timestampUs / 4_000_000) % 1);
    landmarks[nose + 1] = 0.5;
    landmarks[nose + 3] = luma;
    return { present: true, personCount: 1, landmarks, mask: null, sourceTimestampUs: timestampUs };
  }

  dispose(): void {}
}

export const zeroFeatures: FeatureSource = { at: () => ZERO_FEATURES };
export const noMusicalTime: MusicalTimeSource = { at: () => NO_MUSICAL_TIME };
