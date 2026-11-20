/** Output presets and H.264 codec string selection. */

export interface OutputPreset {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

export const OUTPUT_PRESETS: readonly OutputPreset[] = [
  { id: '1080p30', width: 1920, height: 1080, fps: 30 },
  { id: '1080p60', width: 1920, height: 1080, fps: 60 },
  { id: '1080x1920p30', width: 1080, height: 1920, fps: 30 },
  { id: '1080x1920p60', width: 1080, height: 1920, fps: 60 },
];

/** H.264 level limits (Table A-1): [level_idc, MaxFS (macroblocks), MaxMBPS]. */
const AVC_LEVELS: readonly (readonly [number, number, number])[] = [
  [30, 1620, 40_500],
  [31, 3600, 108_000],
  [32, 5120, 216_000],
  [40, 8192, 245_760],
  [41, 8192, 245_760],
  [42, 8704, 522_240],
  [50, 22_080, 589_824],
  [51, 36_864, 983_040],
  [52, 36_864, 2_073_600],
  [60, 139_264, 4_177_920],
  [61, 139_264, 8_355_840],
  [62, 139_264, 16_711_680],
];

/** Smallest H.264 level_idc that fits width x height at fps (frame size, MB rate, and the sqrt(8*MaxFS) dimension cap). */
export function avcLevelFor(width: number, height: number, fps: number): number {
  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const fs = mbW * mbH;
  for (const [level, maxFs, maxMbps] of AVC_LEVELS) {
    const maxDim = Math.sqrt(maxFs * 8);
    if (fs <= maxFs && fs * fps <= maxMbps && mbW <= maxDim && mbH <= maxDim) return level;
  }
  throw new RangeError(`no H.264 level fits ${width}x${height}@${fps}`);
}

/** WebCodecs codec string for H.264 High profile (yuv420p 8-bit) at the needed level, e.g. avc1.64002a. */
export function avcCodecString(width: number, height: number, fps: number): string {
  return `avc1.6400${avcLevelFor(width, height, fps).toString(16).padStart(2, '0')}`;
}

/** Default video bitrate: ~0.1 bits/pixel/frame, clamped. Particles are high-entropy; bias high. */
export function defaultVideoBitrate(width: number, height: number, fps: number): number {
  return Math.min(80_000_000, Math.max(4_000_000, Math.round(width * height * fps * 0.1)));
}
